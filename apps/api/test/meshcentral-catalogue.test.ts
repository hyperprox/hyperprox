// The MeshCentral Catalogue entry: the recipe and its install script (npm, its own user, systemd, TLS, no secret on a
// command line), the setup (HyperProx's own account through the plug-in's account script, the plug-in connected, the group
// allowlist seeded, an existing connection left alone), and the wizard end to end on a fake cluster, then its roll-back
// disconnecting the plug-in. Names and addresses are made up.
import { test } from "node:test"
import assert from "node:assert/strict"
import { findRecipe, CATALOGUE } from "../src/lib/catalogue"
import { MESHCENTRAL_RECIPE, MESHCENTRAL_SCRIPT, MC_TARGET, runMeshcentralSetup, meshcentralUrl } from "../src/lib/meshcentral/catalogue"
import { ACCOUNT_USER, FULL_RIGHTS } from "../src/lib/meshcentral/account"
import { installScript } from "../src/lib/install-script"
import { previewInstall, applyPreview, startRollback, forgetInstallRecord } from "../src/lib/catalogue-installer"
import { FakePve, deps, INPUT, settled } from "./fakes/catalogue-pve"
import { memStore } from "./fakes/mesh-store"

const FP = "AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99"
const ADDRESS_OUT = `HPX_IP 192.0.2.40\nHPX_FP ${FP}`

const OWNER = "a@example.com"
const GROUP = "mesh//AbCdEfGh12345678"
const PASS = "Zx9_fakeServicePass_0123456789"
const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64")
/** What the plug-in's account script prints when MeshCentral made the account as asked. */
const ACCOUNT_OK = [
  `HPX_GROUPS ${b64([{ id: GROUP, name: "HyperProx" }])}`,
  `HPX_CHECK ${b64({ found: true, siteadmin: 0, links: { [GROUP]: FULL_RIGHTS } })}`,
  `HPX_PASS ${PASS}`,
].join("\n")

test("recipe: in the Catalogue, an unprivileged plain container of a sensible size, publishable over https", () => {
  assert.equal(findRecipe("meshcentral"), MESHCENTRAL_RECIPE)
  assert.ok(CATALOGUE.includes(MESHCENTRAL_RECIPE))
  const r = MESHCENTRAL_RECIPE
  assert.equal(r.needsDocker, false)
  assert.deepEqual(r.defaults, { cores: 1, memoryMb: 1024, diskGb: 8 })
  assert.equal(r.publishable, true)
  assert.equal(r.forwardScheme, "https")
  assert.equal(r.port, 443)
  assert.equal(r.setup, "meshcentral")
  assert.equal(r.info?.plugin, "meshcentral")
})

test("script: npm as its own user, systemd unit not as root, own certificate, no sign-up, secrets never on argv", () => {
  const s = MESHCENTRAL_SCRIPT
  assert.match(s, /useradd --system --user-group .*"\$MC_USER"/)
  assert.match(s, /^MC_USER=meshcentral$/m)
  assert.match(s, /AS npm install .*meshcentral@\d+\.\d+\.\d+/)
  assert.match(s, /^User=\$MC_USER$/m)
  assert.ok(!/^User=root/m.test(s))
  assert.match(s, /"cert": "\$MC_IP", "port": 443/)
  assert.match(s, /"newAccounts": false/)
  // MeshCentral's documented admin commands, as its user, the password only through the preload's placeholder.
  assert.match(s, /ASP timeout \d+ node node_modules\/meshcentral --createaccount admin --pass @HPX_PASS@/)
  assert.match(s, /AS timeout \d+ node node_modules\/meshcentral --adminaccount admin/)
  assert.ok(!s.includes("--pass \"$MC_ADMIN_PASSWORD\"") && !s.includes("--loginpass \"$"))
  assert.match(s, /runuser -u "\$MC_USER" --/)
  // The generated script carries the password only in its export line.
  const full = installScript(MESHCENTRAL_RECIPE, "debian" as any, { MC_HOSTS: "192.0.2.40:443", MC_ADMIN_PASSWORD: "pw-made-up-1234567890" })
  assert.equal(full.split("pw-made-up-1234567890").length - 1, 1)
})

test("target: the account script runs MeshCentral's tool as the service user, over TLS on 443", () => {
  assert.deepEqual({ user: MC_TARGET.user, port: MC_TARGET.port, tls: MC_TARGET.tls }, { user: "meshcentral", port: 443, tls: true })
  assert.equal(meshcentralUrl("192.0.2.40/24"), "https://192.0.2.40")
})

function setupDeps(over: { account?: string; ready?: boolean; noCert?: boolean } = {}) {
  const added: Array<Record<string, any>> = []
  const seeded: string[] = []
  const scripts: string[] = []
  return {
    added, scripts, seeded,
    d: {
      sh: async (script: string) => {
        scripts.push(script)
        if (script.startsWith("curl")) return { code: 0, output: over.ready === false ? "000" : "200" }
        if (script.includes("HPX_IP")) return { code: 0, output: over.noCert ? "HPX_IP 192.0.2.40" : ADDRESS_OUT }
        return { code: 0, output: over.account ?? ACCOUNT_OK }
      },
      wait: async () => {},
      addConnection: async (c: Record<string, any>) => { added.push(c); return "mabcd1234" },
      seed: async (id: string) => { seeded.push(id) },
    },
  }
}
const steps = () => { const m = new Map<string, any>(); return { m, step: (id: string) => { const s = { id, status: "running" } as any; m.set(id, s); return s } } }

test("setup: makes hyperprox through the plug-in's account script, ADDS a connection pinned to the container's own certificate, seeds it", async () => {
  const t = setupDeps(), s = steps()
  const out = await runMeshcentralSetup({ ip: "192.0.2.40", name: "mesh-a", vmid: 940 }, s.step, t.d)
  assert.deepEqual(out, { url: "https://192.0.2.40", connected: true, connectionId: "mabcd1234" })
  assert.deepEqual(t.added, [{ name: "mesh-a", url: "https://192.0.2.40", user: ACCOUNT_USER, pass: PASS, fingerprint: FP, vmid: 940 }])
  assert.ok(!("insecure_tls" in t.added[0]), "TLS verification is never switched off")
  assert.deepEqual(t.seeded, ["mabcd1234"])
  const acct = t.scripts.find(x => x.includes("HPX_INNER"))!
  assert.match(acct, /runuser -u "\$U" -- bash -s/)
  assert.match(acct, /U='meshcentral'/)
  assert.ok(t.scripts.some(x => x.includes("webserver-cert-public.crt") && x.includes("-fingerprint -sha256")), "the certificate is read inside the container")
  for (const id of ["mc-ready", "mc-account", "mc-plugin"]) assert.equal(s.m.get(id).status, "done")
  assert.ok(!JSON.stringify([...s.m.values()]).includes(PASS))
})

test("setup: published, the connection gets the public name and needs no pin", async () => {
  const t = setupDeps()
  await runMeshcentralSetup({ ip: "192.0.2.40", publicUrl: "https://mesh.example.com" }, steps().step, t.d)
  assert.equal(t.added[0].url, "https://mesh.example.com")
  assert.equal(t.added[0].fingerprint, undefined)
  assert.ok(!t.scripts.some(x => x.includes("webserver-cert-public.crt")))
})

test("setup: a certificate that cannot be read means no connection (never TLS off)", async () => {
  const t = setupDeps({ noCert: true })
  await assert.rejects(runMeshcentralSetup({ ip: "192.0.2.40" }, steps().step, t.d), /certificate/)
  assert.equal(t.added.length, 0)
})

test("setup: an account with site rights or missing group rights is refused and its login not kept", async () => {
  const bad = [`HPX_GROUPS ${b64([{ id: GROUP, name: "HyperProx" }])}`, `HPX_CHECK ${b64({ found: true, siteadmin: 1, links: { [GROUP]: FULL_RIGHTS } })}`, `HPX_PASS ${PASS}`].join("\n")
  const t = setupDeps({ account: bad })
  await assert.rejects(runMeshcentralSetup({ ip: "192.0.2.40" }, steps().step, t.d), /site administrator/)
  assert.equal(t.added.length, 0)
})

test("setup: a server that never answers fails with where to look", async () => {
  const t = setupDeps({ ready: false })
  await assert.rejects(runMeshcentralSetup({ ip: "192.0.2.40" }, steps().step, t.d), /journalctl -u meshcentral/)
})

function wizard() {
  const pve = new FakePve()
  const { io, store: conns } = memStore()
  const vault = new Map<string, Record<string, string>>()
  const seeded: string[] = []
  const d = deps(pve, {
    arr: () => ({ http: (async () => ({ status: 200, body: "" })) as any, nodeRun: async () => ({ code: 0, output: "" }), pluginSettings: async () => ({}),
      savePluginSettings: async () => {}, localAddressTo: async () => null, mediaServer: async () => null }) as any,
    exec: async (o: any) => ({ code: 0, output: o.script.startsWith("curl") ? "200" : o.script.includes("HPX_INNER") ? ACCOUNT_OK : o.script.includes("HPX_IP") ? ADDRESS_OUT : "", timedOut: false }) as any,
    saveSecrets: async (c: string, p: string, v: Record<string, string>) => { vault.set(`${c}/${p}`, { ...(vault.get(`${c}/${p}`) ?? {}), ...v }) },
    readSecrets: async (c: string, p: string) => vault.get(`${c}/${p}`) ?? {}, deleteSecrets: async (c: string, p: string) => { vault.delete(`${c}/${p}`) },
    probe: async () => { throw new Error("MeshCentral is checked over HTTPS by its setup, not the generic probe") },
    meshSeed: async (id?: string) => { seeded.push(String(id)) },
    meshStore: () => conns,
  } as any)
  return { pve, io, conns, vault, d, seeded }
}

test("wizard: installs, ADDS a pinned connection with hyperprox's login in the vault, seeds; roll-back removes only that connection", async () => {
  const w = wizard()
  // A server connected before this install is never replaced.
  await w.conns.create({ name: "Elsewhere", url: "https://elsewhere.example.org", user: "someone", pass: "x" })
  const r = await previewInstall({ ...INPUT({ recipeId: "meshcentral", hostname: "mesh", vmid: 941, ip: "192.0.2.41/24", cores: 1, memoryMb: 1024, diskGb: 8 }), options: {} } as any, OWNER, w.d)
  assert.deepEqual(r.errors, [], JSON.stringify(r))
  const job = await settled((await applyPreview(r.preview!.id, OWNER, w.d)).jobId)
  assert.equal(job.status, "completed", `${job.error} ${JSON.stringify(job.steps.filter(x => x.status !== "done"))}`)
  assert.equal(w.pve.creates[0].body.get("unprivileged"), "1")
  assert.deepEqual(job.steps.map(s => s.id).slice(-3), ["mc-ready", "mc-account", "mc-plugin"])
  const list = await w.conns.list()
  assert.equal(list.length, 2)
  const mine = list.find(x => x.origin === "catalogue")!
  assert.equal(mine.vmid, 941)
  const st = await w.conns.settings(mine.id)
  assert.deepEqual([st.public_url, st.login_user, st.login_pass, st.tls_fingerprint], ["https://192.0.2.41", "hyperprox", PASS, FP])
  assert.notEqual(st.insecure_tls, "true")
  assert.equal((await w.conns.settings("default")).public_url, "https://elsewhere.example.org", "the earlier server is untouched")
  assert.deepEqual(job.connected, { plugin: "meshcentral", instanceId: mine.id, url: "https://192.0.2.41" })
  assert.equal(job.url, "https://192.0.2.41")
  assert.deepEqual(w.seeded, [mine.id])
  assert.ok(w.vault.get("apps/meshcentral-941")?.admin_password)
  assert.ok(!JSON.stringify(job).includes(PASS) && !job.log.includes(PASS))

  // Uninstalled (its guest removed): only the connection this install made goes with it.
  const said = await forgetInstallRecord(job.jobId, w.d)
  assert.match(said, /MeshCentral connection this install made was removed/)
  assert.deepEqual((await w.conns.list()).map(x => x.id), ["default"])
  assert.equal((await w.conns.settings("default")).login_user, "someone")
})

test("wizard: a failed account step rolls back the container and never touches the plug-in", async () => {
  const w = wizard()
  const exec = (w.d as any).exec
  ;(w.d as any).exec = async (o: any) => o.script.includes("HPX_INNER") ? { code: 1, output: "HPX_ERR no_key", timedOut: false } : exec(o)
  const r = await previewInstall({ ...INPUT({ recipeId: "meshcentral", hostname: "mesh", vmid: 943, ip: "192.0.2.43/24", cores: 1, memoryMb: 1024, diskGb: 8 }), options: {} } as any, OWNER, w.d)
  const job = await settled((await applyPreview(r.preview!.id, OWNER, w.d)).jobId)
  assert.equal(job.status, "failed")
  assert.deepEqual(await w.conns.list(), [])
  const rb = await startRollback(job.jobId, OWNER, w.d)
  for (let i = 0; i < 300 && rb.status === "running"; i++) await new Promise(res => setTimeout(res, 10))
  assert.equal(rb.status, "done", JSON.stringify(rb))
})

/**
 * An install made before multi-server support: its job names no connection, and the plug-in's own settings (connection
 * "default") are its login. Built by installing, then putting the vault and the job back into that older shape.
 */
async function legacyInstall(vmid: number, ip: string) {
  const w = wizard()
  const r = await previewInstall({ ...INPUT({ recipeId: "meshcentral", hostname: "mesh", vmid, ip: `${ip}/24`, cores: 1, memoryMb: 1024, diskGb: 8 }), options: {} } as any, OWNER, w.d)
  assert.deepEqual(r.errors, [], JSON.stringify(r))
  const job = await settled((await applyPreview(r.preview!.id, OWNER, w.d)).jobId)
  assert.equal(job.status, "completed", job.error)
  w.io.data.clear()
  w.io.data.set("meshcentral", new Map([["public_url", `https://${ip}`], ["login_user", "hyperprox"], ["login_pass", PASS], ["desktop_groups", GROUP]]))
  job.connected = { plugin: "meshcentral", url: `https://${ip}` }
  ;(w.d as any).pluginCreds = {
    get: (p: string, k: string) => w.io.get("plugin", p, k), set: (p: string, k: string, v: string) => w.io.set("plugin", p, k, v, false),
    del: (p: string, k: string) => w.io.del("plugin", p, k), delProvider: (p: string) => w.io.remove("plugin", p),
  }
  return { w, job }
}

test("uninstall, pre-multi-server install: with only its own connection, the plug-in's settings go (as before)", async () => {
  const { w, job } = await legacyInstall(944, "192.0.2.44")
  const said = await forgetInstallRecord(job.jobId, w.d)
  assert.match(said, /MeshCentral plug-in connection this install made was removed/)
  assert.equal(w.io.data.has("meshcentral"), false)
  assert.deepEqual(await w.conns.list(), [])
})

test("uninstall, pre-multi-server install: clears connection default only, servers added since are kept", async () => {
  const { w, job } = await legacyInstall(945, "192.0.2.45")
  const other = await w.conns.create({ name: "Lab mesh", url: "https://10.20.0.41", user: "labuser", pass: "made-up-pass" })
  assert.deepEqual((await w.conns.list()).map(x => x.id), ["default", other.id])
  const said = await forgetInstallRecord(job.jobId, w.d)
  assert.match(said, /MeshCentral plug-in connection this install made was removed/)
  assert.deepEqual((await w.conns.list()).map(x => x.id), [other.id], "the index keeps the other server")
  assert.deepEqual(await w.conns.settings("default"), {})
  const st = await w.conns.settings(other.id)
  assert.deepEqual([st.public_url, st.login_user, st.login_pass], ["https://10.20.0.41", "labuser", "made-up-pass"])
})

test("uninstall, pre-multi-server install: a default connection moved to another server is left as it is", async () => {
  const { w, job } = await legacyInstall(946, "192.0.2.46")
  await w.conns.update("default", { url: "https://10.20.0.40", user: "office", pass: "made-up-pass" })
  const other = await w.conns.create({ name: "Lab mesh", url: "https://10.20.0.41", user: "labuser", pass: "made-up-pass" })
  const said = await forgetInstallRecord(job.jobId, w.d)
  assert.match(said, /no longer points at this install/)
  assert.deepEqual((await w.conns.list()).map(x => x.id), ["default", other.id])
  assert.equal((await w.conns.settings("default")).login_user, "office")
})
