import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseWpPlan, parseGhostPlan, pickItems, updateScript, parseFatals, type SitePlan } from '../src/lib/site-updates/plan'
import { windowStart, dueNow, checkSettings, DEFAULT_SETTINGS } from '../src/lib/site-updates/schedule'
import { runSiteUpdate, sweepSnapshots, statusClass, type RunDeps, type RunRecord } from '../src/lib/site-updates/run'
import { tick, startRun, type ServiceDeps, type SiteUpdateStore } from '../src/lib/site-updates/service'
import type { SiteRecord } from '../src/lib/sites'

const site: SiteRecord = { id: 's1', recipeId: 'wordpress', name: 'Blog', vmid: 101, node: 'n1', url: 'https://blog.example.com', createdAt: 1, owner: 'x', jobId: 'j' } as SiteRecord

const WP_OUT = [
  'HPXU core 6.8.1',
  'HPXU coreupd', '[{"version":"6.8.2","update_type":"minor"},{"version":"7.0","update_type":"major"}]',
  'HPXU plugins', '[{"name":"akismet","version":"5.3","update_version":"5.4"},{"name":"big-one","version":"1.9","update_version":"2.0"},{"name":"bad name;rm","version":"1","update_version":"2"}]',
  'HPXU themes', 'Success: nothing to update', 'HPXU end',
].join('\n')

test('wp plan parsing: core, plugins, themes; unsafe names are dropped, major is flagged', () => {
  const p = parseWpPlan(WP_OUT, 5)
  assert.deepEqual(p.items.map(i => `${i.kind}:${i.name}:${i.from}>${i.to}:${i.major}`), ['core:WordPress:6.8.1>6.8.2:false', 'core:WordPress:6.8.1>7.0:true', 'plugin:akismet:5.3>5.4:false', 'plugin:big-one:1.9>2.0:true'])
  assert.deepEqual(pickItems(p, 'minor').map(i => i.name), ['WordPress', 'akismet'])
  assert.deepEqual(pickItems(p, 'all').map(i => i.to), ['7.0', '5.4', '2.0'])
  assert.match(updateScript('wordpress', pickItems(p, 'minor'), 'minor'), /core update --minor[\s\S]*plugin update 'akismet'/)
  assert.ok(parseWpPlan('HPXU core 6.8', 1).problem)
  assert.equal(parseWpPlan('HPXU core 6.8.1\nHPXU coreupd\n\nHPXU plugins\n[]\nHPXU themes\n[]\nHPXU end', 1).items.length, 0)
})

test('a plugin or theme name that starts with a dash is never taken (it could be read as an option)', () => {
  const out = 'HPXU core 6.8.1\nHPXU coreupd\n\nHPXU plugins\n[{"name":"--all","version":"1","update_version":"2"},{"name":"-x","version":"1","update_version":"2"},{"name":"ok-1","version":"1","update_version":"2"}]\nHPXU themes\n[]\nHPXU end'
  assert.deepEqual(parseWpPlan(out, 1).items.map(i => i.name), ['ok-1'])
  assert.throws(() => updateScript('wordpress', [{ kind: 'plugin', name: '--all', from: '1', to: '2', major: false }], 'all'))
})

test('ghost plan parsing and fatal counts', () => {
  const p = parseGhostPlan('HPXU current\nGhost-CLI version: 1.27.0\nGhost version: 5.80.0 (at /var/www/g)\nHPXU latest\n5.82.1\nHPXU end', 1)
  assert.equal(p.items[0].to, '5.82.1'); assert.equal(p.items[0].major, false)
  assert.equal(parseGhostPlan('HPXU current\nGhost version: 5.82.1\nHPXU latest\n5.82.1\nHPXU end', 1).items.length, 0)
  assert.equal(parseFatals('HPXF 7'), 7)
})

// ── a fake container ─────────────────────────────────────────────────────────

function fake(opts: { capable?: boolean | null; breakAfter?: 'status' | 'fatal' | null; snapFails?: boolean; busy?: string[] } = {}) {
  const log: string[] = []
  const state = { updated: false, rolledBack: false, snaps: [] as string[] }
  const saved: RunRecord[] = []
  let t = 1_000_000
  const d: RunDeps = {
    run: async (_s, script) => {
      if (script.includes('HPXF')) return { code: 0, output: `HPXF ${state.updated && opts.breakAfter === 'fatal' && !state.rolledBack ? 3 : 0}` }
      log.push('update'); state.updated = true
      return { code: 0, output: 'HPXU done' }
    },
    probe: async url => {
      const broken = state.updated && !state.rolledBack && opts.breakAfter === 'status'
      if (url.endsWith('/wp-login.php')) return { status: broken ? 500 : 200, body: '<form id="loginform">' }
      return { status: broken ? 500 : 301, body: '' }
    },
    snapshotCapable: async () => opts.capable === undefined ? true : opts.capable,
    snapshot: async (_s, n) => { log.push('snapshot'); if (opts.snapFails) throw new Error('storage full'); state.snaps.push(n) },
    snapshots: async () => state.snaps,
    rollback: async () => { log.push('rollback'); state.rolledBack = true },
    deleteSnapshot: async (_s, n) => { log.push('delete'); state.snaps = state.snaps.filter(x => x !== n) },
    busy: () => opts.busy ?? [],
    begin: () => () => {},
    save: async r => { saved.push(structuredClone(r)) },
    now: () => t, sleep: async ms => { t += ms },
  }
  return { d, log, state, saved }
}
const plan: SitePlan = parseWpPlan(WP_OUT, 1)
const go = (f: ReturnType<typeof fake>, keepHours = 24) => runSiteUpdate(site, plan, { mode: 'minor', keepHours, trigger: 'manual' }, f.d)

test('a healthy update keeps the snapshot for the set hours, and the sweep removes it later', async () => {
  const f = fake(); const r = await go(f)
  assert.equal(r.state, 'ok'); assert.deepEqual(f.log, ['snapshot', 'update'])
  assert.ok(r.snapshot && r.snapshot.deleteAt! > f.d.now())
  const sites = new Map([[site.id, site]])
  assert.deepEqual(await sweepSnapshots([r], sites, f.d), [])
  await f.d.sleep(25 * 3_600_000)
  assert.equal((await sweepSnapshots([r], sites, f.d)).length, 1); assert.ok(r.snapshot!.removed)
  const z = fake(); const r0 = await go(z, 0); assert.deepEqual(z.log, ['snapshot', 'update', 'delete']); assert.ok(r0.snapshot!.removed)
})

test('no snapshot possible (bind mount): stops with a reason, changes nothing, offers the backup fix', async () => {
  const f = fake({ capable: false }); const r = await go(f)
  assert.equal(r.state, 'stopped'); assert.deepEqual(f.log, []); assert.equal(r.fix, 'backup'); assert.match(r.summary, /bind-mounted/)
  const g = fake({ snapFails: true }); const r2 = await go(g)
  assert.equal(r2.state, 'stopped'); assert.ok(!g.log.includes('update')); assert.match(r2.summary, /storage full/)
  const h = fake({ capable: null }); assert.equal((await go(h)).state, 'stopped'); assert.deepEqual(h.log, [])
})

test('a site broken by the update is rolled back automatically, and proven to answer again', async () => {
  const f = fake({ breakAfter: 'status' }); const r = await go(f)
  assert.equal(r.state, 'rolled-back'); assert.deepEqual(f.log.slice(0, 3), ['snapshot', 'update', 'rollback'])
  assert.match(r.summary, /wp-login answered 500/); assert.ok(r.steps.some(s => /answers again/.test(s.label) && s.ok === true))
  assert.ok(r.snapshot?.removed)
})

test('a new PHP fatal alone triggers the rollback', async () => {
  const f = fake({ breakAfter: 'fatal' }); const r = await go(f)
  assert.equal(r.state, 'rolled-back'); assert.match(r.summary, /3 new PHP fatal errors/); assert.ok(f.log.includes('rollback'))
})

test('status class: a redirect before and after is the same class; a 500 is not', () => {
  assert.equal(statusClass(200), statusClass(301)); assert.notEqual(statusClass(200), statusClass(500)); assert.notEqual(statusClass(200), statusClass(null))
})

test('schedule windows: weekday, hour, length, past midnight, once per window', () => {
  const s = { ...DEFAULT_SETTINGS, enabled: true, day: 0, hour: 22, hours: 4 } // Sunday 22:00-02:00
  const sun = new Date(2026, 11, 13, 23, 0), mon = new Date(2026, 11, 14, 1, 30), later = new Date(2026, 11, 14, 2, 30), before = new Date(2026, 11, 13, 21, 59)
  assert.equal(sun.getDay(), 0)
  assert.ok(windowStart(sun, s) !== null); assert.equal(windowStart(mon, s), windowStart(sun, s))
  assert.equal(windowStart(later, s), null); assert.equal(windowStart(before, s), null)
  const w = windowStart(sun, s)!
  assert.equal(dueNow(sun, s, null, false).due, true)
  assert.equal(dueNow(sun, s, w, false).due, false)
  assert.equal(dueNow(sun, s, null, true).due, false)
  assert.equal(dueNow(sun, { ...s, enabled: false }, null, false).due, false)
  assert.ok(checkSettings({ day: 9 }).error); assert.ok(checkSettings({ mode: 'x' }).error); assert.equal(checkSettings({}).value?.enabled, false)
})

// ── the lock ────────────────────────────────────────────────────────────────

function service(f: ReturnType<typeof fake>, cfg: unknown, nowDate: Date, busy: string[] = []) {
  const kv = new Map<string, unknown>(); kv.set('cfg:s1', cfg)
  const store: SiteUpdateStore = { get: async (k, id) => (kv.get(`${k}:${id}`) as any) ?? null, put: async (k, id, v) => { kv.set(`${k}:${id}`, v) } }
  const d: ServiceDeps = { ...f.d, busy: () => busy, now: () => nowDate.getTime(), sleep: async () => {}, store, sites: async () => [site], site: async () => site, unlocked: () => true, log: () => {},
    run: async (s, script) => script.includes('HPXU core') || script.includes('wpc core check-update') ? { code: 0, output: WP_OUT } : f.d.run(s, script),
    save: async r => { await store.put('last', r.siteId, r) } }
  return { d, kv }
}

test('a run never starts while an Updates run (or any busy marker) is going; the window waits and tries again', async () => {
  const f = fake(); const when = new Date(2026, 11, 13, 3, 30)
  const s = { ...DEFAULT_SETTINGS, enabled: true, day: 0, hour: 3, hours: 3 }
  const busy = service(f, s, when, ['an Updates run is running'])
  assert.deepEqual(await tick(busy.d), []); assert.deepEqual(f.log, []); assert.equal(busy.kv.get('win:s1'), undefined)
  assert.equal((await startRun(site, { mode: 'minor', trigger: 'manual' }, busy.d)).started, false)
  const free = service(f, s, when)
  assert.deepEqual(await tick(free.d), ['started s1'])
  assert.equal((free.kv.get('last:s1') as RunRecord).state, 'ok')
  assert.deepEqual(await tick(free.d), [], 'once per window')
  const off = service(fake(), { ...s, enabled: false }, when); assert.deepEqual(await tick(off.d), [])
})

test("the note: the Updates-page line is the card's, never repeated here; a GitLab site names its branch and interval", async () => {
  const { noteFor } = await import("../src/lib/site-updates/plan")
  for (const recipeId of ["static-site", "adopted-static", "starlight-docs", "adopted-other"]) assert.doesNotMatch(noteFor({ recipeId }), /Operating-system/)
  const git = (mode: "webhook" | "polling") => ({ repoPath: "team/docs", projectId: 1, sshUrl: "", branch: "pages", dir: "", webRoot: "/var/www/site", keyId: null, hookId: null, mode, modeReason: "", releases: [] })
  assert.equal(noteFor({ recipeId: "adopted-static", git: git("polling") }), "This site updates from GitLab: branch pages, checked every 5 minutes.")
  assert.equal(noteFor({ recipeId: "static-site", git: git("webhook") }), "This site updates from GitLab: branch pages, published on every push.")
  assert.doesNotMatch(noteFor({ recipeId: "starlight-docs", git: git("polling") }), /does not read updates/)
})
