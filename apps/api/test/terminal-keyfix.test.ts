// "Add HyperProx's key" on a refused Deck pane, and the key the Catalogue and website installers give a new container.
import { test } from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtempSync, writeFileSync, readFileSync, statSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  publicKeyLine, untrustedTag, addKeyScript, manualAddKeyCommand, planKeyFix, applyKeyFix, terminalKeyForNewContainer,
  keyFingerprint, KeyFixRefusal, TERMINAL_KEY_COMMENT, type KeyFixDeps,
} from "../src/lib/terminal-keyfix"
import { createFromPlan, type InstallPlan } from "../src/lib/catalogue-installer"
import { findRecipe } from "../src/lib/catalogue"
import { requiredRole } from "../src/lib/roles"
import { readableKeyPair } from "./ssh-test-keys"

const { utils } = require("ssh2") as typeof import("ssh2")
const KP = readableKeyPair(utils, "ed25519", { comment: "anything" })
const BODY = KP.public.trim().split(/\s+/)[1]
const LINE = `ssh-ed25519 ${BODY} ${TERMINAL_KEY_COMMENT}`

test("the public line is worked out from the saved private key and labelled hyperprox-terminal", () => {
  assert.equal(publicKeyLine({ privateKey: KP.private }), LINE)
  assert.equal(publicKeyLine({ password: "x" } as any), null)
  assert.equal(publicKeyLine({ privateKey: "not a key" }), null)
  assert.ok(!publicKeyLine({ privateKey: KP.private })!.includes("PRIVATE"))
})

test("public, demo and untrusted tags are honoured however they are written", () => {
  for (const t of ["demo", "Public", "web;untrusted", "public-demo", "demo_site", "a,b,demo"]) assert.ok(untrustedTag(t), t)
  for (const t of ["", undefined, "community-script", "web;prod", "publican", "demographics"]) assert.equal(untrustedTag(t), null, String(t))
})

test("the add script is idempotent, keeps what was there and sets 0700 / 0600", () => {
  const dir = mkdtempSync(join(tmpdir(), "hpx-keyfix-"))
  try {
    const script = addKeyScript(LINE).replaceAll("/root", dir)
    const run = () => execFileSync("bash", ["-c", script], { encoding: "utf8" })
    assert.match(run(), /HPX-KEY added[\s\S]*HPX-KEY-COUNT 1/)
    assert.equal(statSync(join(dir, ".ssh")).mode & 0o777, 0o700)
    assert.equal(statSync(join(dir, ".ssh/authorized_keys")).mode & 0o777, 0o600)
    assert.match(run(), /HPX-KEY present[\s\S]*HPX-KEY-COUNT 1/)
    // An existing file with no newline at the end: the key goes on a line of its own.
    writeFileSync(join(dir, ".ssh/authorized_keys"), "ssh-ed25519 AAAAexisting someone")
    assert.match(run(), /HPX-KEY added/)
    assert.deepEqual(readFileSync(join(dir, ".ssh/authorized_keys"), "utf8").split("\n"), ["ssh-ed25519 AAAAexisting someone", LINE, ""])
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test("scripts and commands carry only a checked public key line", () => {
  assert.throws(() => addKeyScript("ssh-ed25519 AAAA'; rm -rf / # hyperprox-terminal"))
  assert.throws(() => addKeyScript(`ssh-ed25519 ${BODY} someone-else`))
  assert.match(manualAddKeyCommand(LINE), /^mkdir -p \/root\/\.ssh && chmod 700/)
  assert.ok(manualAddKeyCommand(LINE).includes(LINE))
})

// ── The plan and the fix, against a fake home cluster, a fake remote server and a fake node ─────────────────

function deps(over: Partial<KeyFixDeps> & { tags?: string; user?: string; noKey?: boolean } = {}) {
  const calls = { run: [] as any[], audit: [] as any[] }
  const home = [
    { type: "lxc", vmid: 150, node: "alpha", name: "fresh", status: "running", tags: over.tags ?? "" },
    { type: "qemu", vmid: 160, node: "alpha", name: "vm", status: "running" },
  ]
  const remote = [{ type: "lxc", vmid: 210, node: "far1", name: "remote-ct", status: "running", tags: "" }]
  const d: KeyFixDeps = {
    logins: async () => over.noKey ? [{ username: "root", port: 22, password: "pw" }] : [{ username: over.user ?? "root", port: 22, privateKey: KP.private }],
    manualAddress: async id => id === "ssh-far" ? "10.9.0.10" : id === "ssh-nas" ? "10.0.0.99" : null,
    clusters: () => [{ id: "home", name: "Home cluster" }, { id: "c0123456789", name: "Far" }],
    resources: async id => id === "home" ? home : remote,
    containerConfig: async (id, _n, vmid) => ({ net0: `name=eth0,ip=${id === "home" ? "10.0.0." : "10.9.0."}${vmid % 100}/24` }),
    runInContainer: async (c, script) => { calls.run.push({ c, script }); return { code: 0, output: "HPX-KEY added\nHPX-KEY-COUNT 1\n" } },
    audit: async (...a) => { calls.audit.push(a) },
    ...over,
  }
  return { d, calls }
}

test("a home container is offered the fix", async () => {
  const p = await planKeyFix("lxc-150", deps().d)
  assert.equal(p.offer, "fix")
  assert.deepEqual((p as any).container, { clusterName: "Home cluster", node: "alpha", vmid: 150, name: "fresh" })
})

test("a hand-added host that is a remote server's container is offered the fix there", async () => {
  const p = await planKeyFix("ssh-far", deps().d)
  assert.equal(p.offer, "fix")
  assert.equal((p as any).container.clusterName, "Far")
  assert.equal((p as any).container.vmid, 210)
})

test("a VM, an outside machine and a non-root login get the command with the public key", async () => {
  for (const [id, o] of [["qemu-160", {}], ["ssh-nas", {}], ["lxc-150", { user: "deploy" }]] as const) {
    const p = await planKeyFix(id, deps(o as any).d)
    assert.equal(p.offer, "manual", id)
    assert.ok((p as any).command.includes(LINE), id)
  }
})

test("no saved key: nothing to add", async () => {
  assert.equal((await planKeyFix("lxc-150", deps({ noKey: true }).d)).offer, "none")
})

test("a container tagged demo is refused: no command, no audit, nothing run", async () => {
  const { d, calls } = deps({ tags: "web;demo" })
  const p = await planKeyFix("lxc-150", d)
  assert.equal(p.offer, "refused")
  assert.match(p.words, /tagged "demo"/)
  await assert.rejects(applyKeyFix("lxc-150", { by: "a@b", confirmed: true }, d), (e: any) => e instanceof KeyFixRefusal && e.status === 403)
  assert.equal(calls.run.length, 0)
  assert.equal(calls.audit.length, 0)
})

test("the fix needs a confirm, is audited first with the fingerprint (not the key), and runs in the container", async () => {
  const { d, calls } = deps()
  await assert.rejects(applyKeyFix("lxc-150", { by: "a@b", confirmed: false }, d), /Confirm/)
  assert.equal(calls.run.length, 0)
  const order: string[] = []
  d.audit = async (...a) => { order.push("audit"); calls.audit.push(a) }
  const run = d.runInContainer; d.runInContainer = async (c, s) => { order.push("run"); return run(c, s) }
  const r = await applyKeyFix("lxc-150", { by: "a@b", confirmed: true }, d)
  assert.equal(r.added, true)
  assert.deepEqual(order, ["audit", "run"])
  const [action, resource, details] = calls.audit[0]
  assert.equal(action, "terminal.key.add")
  assert.equal(resource, "home:lxc:150")
  assert.equal(details.key, keyFingerprint(LINE))
  assert.ok(!JSON.stringify(details).includes(BODY))
  assert.equal(calls.run[0].c.vmid, 150)
  assert.ok(calls.run[0].script.includes(LINE))
  assert.ok(!calls.run[0].script.includes("PRIVATE"))
})

test("a fix that does not take, or a node with no login, is reported in words", async () => {
  const { d } = deps({ runInContainer: async () => ({ code: 1, output: "error: CT 150 not running" }) })
  await assert.rejects(applyKeyFix("lxc-150", { by: "a", confirmed: true }, d), /not running/)
  const { d: d2 } = deps({ runInContainer: async () => null })
  await assert.rejects(applyKeyFix("lxc-150", { by: "a", confirmed: true }, d2), /no login for alpha/)
  await assert.rejects(applyKeyFix("qemu-160", { by: "a", confirmed: true }, deps().d), /container it manages/)
})

test("the routes need an operator", () => {
  assert.equal(requiredRole("GET", "/api/terminal/hosts/lxc-150/key-fix"), "operator")
  assert.equal(requiredRole("POST", "/api/terminal/hosts/lxc-150/key-fix"), "operator")
})

// ── Containers the installers create ─────────────────────────────────────────

test("a new container gets the Deck's shared key, audited; never when tagged untrusted, unaudited or when there is none", async () => {
  const G = { node: "pve1", vmid: 120, hostname: "npm" }
  const shared = async () => ({ username: "root", port: 22, privateKey: KP.private })
  const rows: any[] = []
  const audit = async (...a: any[]) => { rows.push(a) }
  assert.equal(await terminalKeyForNewContainer(G, shared, audit), LINE)
  assert.equal(rows.length, 1)
  assert.equal(rows[0][0], "terminal.key.add")
  assert.equal(rows[0][1], "lxc:120")
  assert.equal(rows[0][2].key, keyFingerprint(LINE))
  assert.ok(!JSON.stringify(rows[0]).includes(BODY), "the fingerprint, not the key")
  assert.equal(await terminalKeyForNewContainer({ ...G, tags: "web;demo" }, shared, audit), null)
  assert.equal(await terminalKeyForNewContainer({ ...G, tags: "public-site" }, shared, audit), null)
  assert.equal(rows.length, 1, "a refused container is not audited as given a key")
  assert.equal(await terminalKeyForNewContainer(G, async () => null, audit), null)
  assert.equal(await terminalKeyForNewContainer(G, async () => { throw new Error("locked") }, audit), null)
  assert.equal(await terminalKeyForNewContainer(G, shared, async () => { throw new Error("audit down") }), null, "no audit row, no key")
})

test("the Catalogue (and New website) create sends the key as ssh-public-keys", async () => {
  let body: URLSearchParams | undefined
  const pve: any = {
    fetchStrict: async (_p: string, _m: string, b: string) => { body = new URLSearchParams(b); return "UPID:pve1:1:2:3:vzcreate:120:tok@pve:" },
    waitForTask: async () => {},
  }
  const plan: InstallPlan = {
    recipeId: "nginx-proxy-manager", node: "pve1", vmid: 120, hostname: "npm", cores: 2, memoryMb: 1024, swapMb: 512,
    diskGb: 8, storage: "pool", bridge: "vmbr0", ip: "dhcp", template: "tmpl:vztmpl/debian-13-standard_13.1-2_amd64.tar.zst", unprivileged: true,
  }
  await createFromPlan(plan, findRecipe("nginx-proxy-manager")!, "job-1", pve, () => {}, LINE)
  assert.equal(body!.get("ssh-public-keys"), LINE)
  await createFromPlan(plan, findRecipe("nginx-proxy-manager")!, "job-2", pve)
  assert.equal(body!.has("ssh-public-keys"), false)
  // The installers' own path: asked with the guest as the create makes it (tags included), the decision is the asker's.
  const asked: any[] = []
  await createFromPlan(plan, findRecipe("nginx-proxy-manager")!, "job-3", pve, () => {}, async g => { asked.push(g); return LINE })
  assert.deepEqual(asked, [{ node: "pve1", vmid: 120, hostname: "npm", tags: undefined }])
  assert.equal(body!.get("ssh-public-keys"), LINE)
  await createFromPlan(plan, findRecipe("nginx-proxy-manager")!, "job-4", pve, () => {}, async g => terminalKeyForNewContainer({ ...g, tags: "demo" }, async () => ({ username: "root", port: 22, privateKey: KP.private }), async () => {}))
  assert.equal(body!.has("ssh-public-keys"), false, "a demo-tagged container is refused the key")
  await createFromPlan(plan, findRecipe("nginx-proxy-manager")!, "job-5", pve, () => {}, async () => { throw new Error("vault locked") })
  assert.equal(body!.has("ssh-public-keys"), false, "a failed key lookup is no key, not a failed create")
})

test("an address more than one container has (across servers) is refused, never guessed", async () => {
  // The remote server's container has the same private address as home's CT 150.
  const { d, calls } = deps({ manualAddress: async () => "10.0.0.50", containerConfig: async () => ({ net0: "name=eth0,ip=10.0.0.50/24" }) })
  const p = await planKeyFix("ssh-dup", d)
  assert.equal(p.offer, "refused")
  assert.match(p.words, /more than one container/)
  await assert.rejects(applyKeyFix("ssh-dup", { by: "a@b", confirmed: true }, d), (e: any) => e instanceof KeyFixRefusal && e.status === 409)
  assert.equal(calls.run.length, 0)
  assert.equal(calls.audit.length, 0)
})

test("the plan route (GET key-fix) is rate-limited", async () => {
  const Fastify = (await import("fastify")).default
  const rateLimit = (await import("@fastify/rate-limit")).default
  const { terminalRoutes } = await import("../src/routes/terminal")
  const { setKeyFixDeps } = await import("../src/lib/terminal-keyfix")
  setKeyFixDeps(deps().d)
  const app = Fastify({ logger: false })
  try {
    await app.register(rateLimit, { max: 200, timeWindow: "1 minute" })
    await app.register(terminalRoutes, { prefix: "/api/terminal" })
    const codes: number[] = []
    for (let i = 0; i < 31; i++) codes.push((await app.inject({ method: "GET", url: "/api/terminal/hosts/lxc-150/key-fix" })).statusCode)
    assert.equal(codes[0], 200)
    assert.equal(codes.filter(c => c === 200).length, 30)
    assert.equal(codes.at(-1), 429)
  } finally { setKeyFixDeps(null); await app.close() }
})
