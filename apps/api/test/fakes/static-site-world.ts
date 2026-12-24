// A static site served from GitLab, in a scratch folder: a fake GitLab API, local git repositories, and the container's
// site-deploy run for real with its paths pointed at the scratch folder. Names and addresses are invented.
import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process"
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readlinkSync, rmSync, symlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { StaticGit, type StaticGitDeps } from "../../src/lib/static-git"
import type { SiteRecord } from "../../src/lib/sites"

export const TOKEN = "test-gitlab-token-not-real"
export const git = (cwd: string, ...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.test", ...a], { cwd, encoding: "utf8" }).trim()

export function world(opts: { publicUrl?: string; hookArrives?: boolean; privateUrl?: boolean } = {}) {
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
    hookArrived: async () => opts.hookArrives ?? false, isPrivate: async () => opts.privateUrl ?? false, spawn: p => { spawned.push(p) },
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
export const release = (w: ReturnType<typeof world>) => readlinkSync(w.webRoot)

/** A git server over HTTP (git's own http-backend) for the world's repositories; `down` makes it answer 502, as GitLab does while it
 *  restarts. In a process of its own, because the deploy script is run synchronously. */
export async function gitServer(w: ReturnType<typeof world>): Promise<{ url: string; down(on: boolean): void; stop(): void }> {
  const flag = join(w.S, "gitlab-is-down")
  const child: ChildProcess = spawn(process.execPath, ["-e", `
    const { existsSync } = require("fs"), { spawn } = require("child_process")
    require("http").createServer((q, r) => {
      if (existsSync(${JSON.stringify(flag)})) { r.writeHead(502); return r.end("GitLab is not responding") }
      const u = new URL(q.url, "http://x")
      const p = spawn("git", ["http-backend"], { env: { ...process.env, GIT_PROJECT_ROOT: ${JSON.stringify(join(w.S, "repos"))}, GIT_HTTP_EXPORT_ALL: "1", PATH_INFO: u.pathname,
        QUERY_STRING: u.search.slice(1), REQUEST_METHOD: q.method, CONTENT_TYPE: q.headers["content-type"] || "", HTTP_CONTENT_ENCODING: q.headers["content-encoding"] || "", GIT_PROTOCOL: q.headers["git-protocol"] || "" } })
      q.pipe(p.stdin); const out = []
      p.stdout.on("data", d => out.push(d)); p.on("close", () => {
        const all = Buffer.concat(out), i = all.indexOf("\\r\\n\\r\\n")
        const h = Object.fromEntries(all.subarray(0, i).toString().split("\\r\\n").map(l => l.split(/: (.*)/).slice(0, 2)))
        r.writeHead(Number((h.Status || "200").slice(0, 3)), h); r.end(all.subarray(i + 4))
      })
    }).listen(0, "127.0.0.1", function () { console.log(this.address().port) })`], { stdio: ["ignore", "pipe", "inherit"] })
  const port = await new Promise<string>(ok => child.stdout!.once("data", d => ok(String(d).trim())))
  return { url: `http://127.0.0.1:${port}`, down: on => on ? writeFileSync(flag, "") : rmSync(flag, { force: true }), stop: () => { child.kill() } }
}
