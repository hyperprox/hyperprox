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

function setupDeps(over: { held?: Record<string, string>; account?: string; ready?: boolean } = {}) {
  const saved: Array<[string, Record<string, string>]> = []
  let seeded = 0
  const scripts: string[] = []
  return {
    saved, scripts, seeded: () => seeded,
    d: {
      sh: async (script: string) => {
        scripts.push(script)
        if (script.startsWith("curl")) return { code: 0, output: over.ready === false ? "000" : "200" }
        return { code: 0, output: over.account ?? ACCOUNT_OK }
      },
      wait: async () => {},
      pluginSettings: async () => over.held ?? {},
      savePluginSettings: async (id: string, v: Record<string, string>) => { saved.push([id, v]) },
      seed: async () => { seeded++ },
    },
  }
}
const steps = () => { const m = new Map<string, any>(); return { m, step: (id: string) => { const s = { id, status: "running" } as any; m.set(id, s); return s } } }

test("setup: makes hyperprox through the plug-in's account script, connects the plug-in with its login, seeds the allowlist", async () => {
  const t = setupDeps(), s = steps()
  const out = await runMeshcentralSetup({ ip: "192.0.2.40" }, s.step, t.d)
  assert.deepEqual(out, { url: "https://192.0.2.40", connected: true })
  assert.deepEqual(t.saved, [["meshcentral", { public_url: "https://192.0.2.40", insecure_tls: "true", login_user: ACCOUNT_USER, login_pass: PASS }]])
  assert.equal(t.seeded(), 1)
  const acct = t.scripts.find(x => x.includes("HPX_INNER"))!
  assert.match(acct, /runuser -u "\$U" -- bash -s/)
  assert.match(acct, /U='meshcentral'/)
  for (const id of ["mc-ready", "mc-account", "mc-plugin"]) assert.equal(s.m.get(id).status, "done")
  assert.ok(!JSON.stringify([...s.m.values()]).includes(PASS))
})

test("setup: published, the plug-in gets the public name and checks its certificate", async () => {
  const t = setupDeps()
  await runMeshcentralSetup({ ip: "192.0.2.40", publicUrl: "https://mesh.example.com" }, steps().step, t.d)
  assert.equal(t.saved[0][1].public_url, "https://mesh.example.com")
  assert.equal(t.saved[0][1].insecure_tls, "false")
})

test("setup: a plug-in already following another server is left as it is", async () => {
  const t = setupDeps({ held: { public_url: "https://other.example.net" } }), s = steps()
  const out = await runMeshcentralSetup({ ip: "192.0.2.40" }, s.step, t.d)
  assert.equal(out.connected, false)
  assert.equal(t.saved.length, 0); assert.equal(t.seeded(), 0)
  assert.equal(s.m.get("mc-plugin").status, "skipped")
})

test("setup: an account with site rights or missing group rights is refused and its login not kept", async () => {
  const bad = [`HPX_GROUPS ${b64([{ id: GROUP, name: "HyperProx" }])}`, `HPX_CHECK ${b64({ found: true, siteadmin: 1, links: { [GROUP]: FULL_RIGHTS } })}`, `HPX_PASS ${PASS}`].join("\n")
  const t = setupDeps({ account: bad })
  await assert.rejects(runMeshcentralSetup({ ip: "192.0.2.40" }, steps().step, t.d), /site administrator/)
  assert.equal(t.saved.length, 0)
})

test("setup: a server that never answers fails with where to look", async () => {
  const t = setupDeps({ ready: false })
  await assert.rejects(runMeshcentralSetup({ ip: "192.0.2.40" }, steps().step, t.d), /journalctl -u meshcentral/)
})

function wizard() {
  const pve = new FakePve()
  const store: Record<string, Record<string, string>> = {}
  const vault = new Map<string, Record<string, string>>()
  let seeded = 0
  const creds = {
    get: async (p: string, k: string) => store[p]?.[k] ?? null,
    set: async (p: string, k: string, v: string) => { (store[p] ??= {})[k] = v },
    del: async (p: string, k: string) => { delete store[p]?.[k] },
    delProvider: async (p: string) => { delete store[p] },
  }
  const d = deps(pve, {
    arr: () => ({ http: (async () => ({ status: 200, body: "" })) as any, nodeRun: async () => ({ code: 0, output: "" }), pluginSettings: async (id: string) => store[id] ?? {},
      savePluginSettings: async (id: string, v: any) => { store[id] = { ...v } }, localAddressTo: async () => null, mediaServer: async () => null }) as any,
    exec: async (o: any) => ({ code: 0, output: o.script.startsWith("curl") ? "200" : o.script.includes("HPX_INNER") ? ACCOUNT_OK : "", timedOut: false }) as any,
    saveSecrets: async (c: string, p: string, v: Record<string, string>) => { vault.set(`${c}/${p}`, { ...(vault.get(`${c}/${p}`) ?? {}), ...v }) },
    readSecrets: async (c: string, p: string) => vault.get(`${c}/${p}`) ?? {}, deleteSecrets: async (c: string, p: string) => { vault.delete(`${c}/${p}`) },
    probe: async () => { throw new Error("MeshCentral is checked over HTTPS by its setup, not the generic probe") },
    meshSeed: async () => { seeded++ },
    pluginCreds: creds,
  } as any)
  return { pve, store, vault, d, seeded: () => seeded }
}

test("wizard: installs, connects the plug-in with hyperprox's login in the vault, seeds; roll-back disconnects it", async () => {
  const w = wizard()
  const r = await previewInstall({ ...INPUT({ recipeId: "meshcentral", hostname: "mesh", vmid: 941, ip: "192.0.2.41/24", cores: 1, memoryMb: 1024, diskGb: 8 }), options: {} } as any, OWNER, w.d)
  assert.deepEqual(r.errors, [], JSON.stringify(r))
  const job = await settled((await applyPreview(r.preview!.id, OWNER, w.d)).jobId)
  assert.equal(job.status, "completed", `${job.error} ${JSON.stringify(job.steps.filter(x => x.status !== "done"))}`)
  assert.equal(w.pve.creates[0].body.get("unprivileged"), "1")
  assert.deepEqual(job.steps.map(s => s.id).slice(-3), ["mc-ready", "mc-account", "mc-plugin"])
  assert.deepEqual(w.store.meshcentral, { public_url: "https://192.0.2.41", insecure_tls: "true", login_user: "hyperprox", login_pass: PASS })
  assert.deepEqual(job.connected, { plugin: "meshcentral", url: "https://192.0.2.41" })
  assert.equal(job.url, "https://192.0.2.41")
  assert.equal(w.seeded(), 1)
  assert.ok(w.vault.get("apps/meshcentral-941")?.admin_password)
  assert.ok(!JSON.stringify(job).includes(PASS) && !job.log.includes(PASS))

  // Uninstalled (its guest removed): the connection this install made goes with it.
  const said = await forgetInstallRecord(job.jobId, w.d)
  assert.match(said, /MeshCentral plug-in connection this install made was removed/)
  assert.equal(w.store.meshcentral, undefined)
})

test("wizard: uninstall leaves a plug-in that was moved to another server since", async () => {
  const w = wizard()
  const r = await previewInstall({ ...INPUT({ recipeId: "meshcentral", hostname: "mesh", vmid: 942, ip: "192.0.2.42/24", cores: 1, memoryMb: 1024, diskGb: 8 }), options: {} } as any, OWNER, w.d)
  const job = await settled((await applyPreview(r.preview!.id, OWNER, w.d)).jobId)
  assert.equal(job.status, "completed")
  w.store.meshcentral = { public_url: "https://elsewhere.example.org", login_user: "someone", login_pass: "x" }
  assert.match(await forgetInstallRecord(job.jobId, w.d), /no longer points at this install/)
  assert.equal(w.store.meshcentral.public_url, "https://elsewhere.example.org")
})

test("wizard: a failed account step rolls back the container and never touches the plug-in", async () => {
  const w = wizard()
  const exec = (w.d as any).exec
  ;(w.d as any).exec = async (o: any) => o.script.includes("HPX_INNER") ? { code: 1, output: "HPX_ERR no_key", timedOut: false } : exec(o)
  const r = await previewInstall({ ...INPUT({ recipeId: "meshcentral", hostname: "mesh", vmid: 943, ip: "192.0.2.43/24", cores: 1, memoryMb: 1024, diskGb: 8 }), options: {} } as any, OWNER, w.d)
  const job = await settled((await applyPreview(r.preview!.id, OWNER, w.d)).jobId)
  assert.equal(job.status, "failed")
  assert.equal(w.store.meshcentral, undefined)
  const rb = await startRollback(job.jobId, OWNER, w.d)
  for (let i = 0; i < 300 && rb.status === "running"; i++) await new Promise(res => setTimeout(res, 10))
  assert.equal(rb.status, "done", JSON.stringify(rb))
})
