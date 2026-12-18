// CrowdSec plug-in: the Local API client (login and password only to the saved address, never in an answer or an error),
// the overview worked out from CrowdSec's own records, the actions' order (audit first, read back after), what is never
// blocked, the install scripts and their plan, and the gate (roles, confirmation, API tokens refused). A made-up
// CrowdSec stands in; names and addresses are invented (documentation ranges).
import { test } from "node:test"
import assert from "node:assert/strict"
import { makeClient } from "../src/lib/crowdsec/client"
import { alertHost, hostStats, parseHosts, CrowdsecRefusal, countryName, goSeconds, isLocalAddress, parseAction, parseSiteLabels, deriveSites, readOverview, resetBlocklistCache, runAction, scenarioLabel, type LapiClient } from "../src/lib/crowdsec/service"
import { spawnSync } from 'node:child_process'
import { allowlistScript, cleanupScript, parseCleanup, reconnectScript, REPO_FALLBACK_SUITE, REPO_KEY_FPR, KEYRING, inspectScript, installScript, parseAllowlist, parseInspect, parseInstall, planInstall, proxyFromPeers, type Inspection } from "../src/lib/crowdsec/install"
import { proxyAddressOf, proxyFromList, siteNames, type ProxyListEntry } from "../src/lib/crowdsec/proxy-detect"
import { mkdtempSync, writeFileSync, statSync, readFileSync as readFile, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { requiredRole, needsConfirm } from "../src/lib/roles"
import { tokenForbidden } from "../src/lib/api-tokens"
import { describeAction } from "../src/lib/confirm-text"
import { tileOf, detailOf, crowdsecPlugin } from "../src/plugins/crowdsec"
import { PLUGINS, findPlugin } from "../src/plugins"
import { buildCrowdsecRoutes } from "../src/routes/crowdsec"
import Fastify from "fastify"

const PW = "pw-SECRET-1234567890"
const NOW = Date.parse("2026-01-10T12:00:00Z")
const iso = (secAgo: number) => new Date(NOW - secAgo * 1000).toISOString()

test("client: signs in once, the password goes in the login body only, and nothing outside /v1 is asked for", async () => {
  const seen: Array<{ url: string; headers: Record<string, string>; method: string; body: any }> = []
  const fetcher: any = async (url: string, headers: Record<string, string>, _i: unknown, method: string, body: any) => {
    seen.push({ url, headers, method, body })
    if (url.endsWith('/v1/watchers/login')) return { ok: true, status: 200, text: async () => JSON.stringify({ token: 'tok-1' }), buffer: async () => Buffer.from('') }
    return { ok: !url.includes('/missing'), status: url.includes('/missing') ? 404 : 200, text: async () => '[]', buffer: async () => Buffer.from('[{"id":1}]') }
  }
  const c = makeClient('http://site.example.lan:8080/', 'hyperprox', PW, fetcher)
  assert.deepEqual(await c.get('/v1/alerts?limit=1'), [{ id: 1 }])
  assert.deepEqual(await c.get('/v1/alerts?limit=2'), [{ id: 1 }])
  assert.equal(seen.filter(s => s.url.endsWith('/login')).length, 1, 'one sign-in is reused')
  assert.equal(seen[0].body.password, PW)
  assert.equal(seen[1].headers.Authorization, 'Bearer tok-1')
  assert.ok(seen.every(s => /^hyperprox\/\S+/.test(s.headers['User-Agent'])), 'every request, the login included, sends a name/version User-Agent')
  assert.ok(seen.slice(1).every(s => !JSON.stringify(s).includes(PW)))
  await assert.rejects(() => c.get('/v1/missing'), (e: Error) => /HTTP 404/.test(e.message) && !e.message.includes(PW))
  for (const bad of ['/etc/passwd', '//evil.example/v1/x', '/v1/../x', 'http://evil.example/v1/x']) await assert.rejects(() => c.get(bad), (e: Error) => !e.message.includes(PW), bad)
})

test("client: a 401 on login says CrowdSec refused it; other HTTP codes say it answered with an error", async () => {
  const mk = (status: number) => makeClient('http://site.example.lan:8080', 'hyperprox', PW, (async () => ({ ok: false, status, text: async () => '', buffer: async () => Buffer.from('') })) as any)
  await assert.rejects(() => mk(401).get('/v1/alerts'), (e: any) => e instanceof CrowdsecRefusal && /^CrowdSec refused HyperProx's login\. Reconnect, or check the machine name and password in Settings\.$/.test(e.message) && !e.message.includes(PW))
  await assert.rejects(() => mk(403).get('/v1/alerts'), /refused HyperProx's login/)
  await assert.rejects(() => mk(500).get('/v1/alerts'), (e: Error) => e.message === "CrowdSec answered with an error (HTTP 500).")
})

test("words: Go durations, countries and attack names", () => {
  assert.equal(goSeconds('161h56m46s'), 161 * 3600 + 56 * 60 + 46); assert.equal(goSeconds('9m47s'), 587); assert.equal(goSeconds('-2m29s'), -149); assert.equal(goSeconds('10m0s'), 600); assert.equal(goSeconds('nonsense'), null); assert.equal(goSeconds(''), null)
  assert.equal(countryName('CA'), 'Canada'); assert.equal(countryName(''), 'Unknown'); assert.equal(countryName('zz9'), 'Unknown')
  assert.equal(scenarioLabel('crowdsecurity/http-bf-wordpress_bf'), 'WordPress login brute force')
  assert.equal(scenarioLabel('crowdsecurity/http-cve-probing'), 'Known-exploit (CVE) probe')
  assert.equal(scenarioLabel('hyperprox manual block'), 'Blocked by hand')
})

test("never blocked: private, Tailscale, loopback", () => {
  for (const ip of ['192.168.1.5', '10.1.2.3', '172.16.0.9', '172.31.255.1', '100.64.0.1', '100.127.9.9', '127.0.0.1', '::1', 'fd00::1', '169.254.1.1']) assert.equal(isLocalAddress(ip), true, ip)
  for (const ip of ['203.0.113.50', '8.8.8.8', '172.32.0.1', '100.128.0.1', '2001:db8::1']) assert.equal(isLocalAddress(ip), false, ip)
  assert.throws(() => parseAction({ action: 'block', ip: '192.168.1.5', duration: '1h' }), (e: any) => e.code === 'local_address')
  assert.throws(() => parseAction({ action: 'block', ip: '203.0.113.5', duration: '9y' }), CrowdsecRefusal)
  assert.throws(() => parseAction({ action: 'block', ip: '203.0.113.5; rm -rf /', duration: '1h' }), CrowdsecRefusal)
  assert.throws(() => parseAction({ action: 'zap', ip: '203.0.113.5' }), CrowdsecRefusal)
  assert.deepEqual(parseAction({ action: 'unblock', ip: '203.0.113.5', extra: 1 }), { action: 'unblock', ip: '203.0.113.5' })
})

const alert = (o: any) => ({ id: 1, start_at: iso(60), scenario: 'crowdsecurity/http-bf-wordpress_bf', events_count: 6, source: { ip: '203.0.113.9', cn: 'RU', as_name: 'Example Net' }, decisions: [{ duration: '3h59m0s', origin: 'crowdsec', scenario: 'crowdsecurity/http-bf-wordpress_bf', type: 'ban', value: '203.0.113.9' }], ...o })
function fake(extra: Partial<LapiClient> = {}, calls: string[] = []): LapiClient {
  const active = new Set<string>()
  return {
    async get(path: string) {
      calls.push(`GET ${path}`)
      if (path.startsWith('/v1/alerts?origin=crowdsec')) return [alert({}), alert({ id: 2, start_at: iso(7200), source: { ip: '203.0.113.10', cn: 'CN' }, scenario: 'crowdsecurity/http-cve-probing', decisions: [{ duration: '-30s', origin: 'crowdsec', type: 'ban', value: '203.0.113.10' }] })]
      if (path.startsWith('/v1/alerts?origin=cscli')) return []
      if (path.startsWith('/v1/alerts?origin=CAPI')) return [{ id: 9, decisions: [{ origin: 'CAPI', duration: '100h', value: '198.51.100.1' }, { origin: 'CAPI', duration: '100h', value: '198.51.100.2' }, { origin: 'CAPI', duration: '-5s', value: '198.51.100.3' }] }]
      if (path.startsWith('/v1/alerts?ip=')) { const ip = decodeURIComponent(path.split('ip=')[1].split('&')[0]); return active.has(ip) ? [{ decisions: [{ duration: '1h0m0s', value: ip }] }] : [] }
      return []
    },
    async post(path: string, body: any) { calls.push(`POST ${path}`); for (const a of body) for (const d of a.decisions) active.add(d.value); return ['1'] },
    async del(path: string) { calls.push(`DEL ${path}`); active.delete(decodeURIComponent(path.split('ip=')[1])); return { nbDeleted: '1' } },
    ...extra,
  }
}

test("overview: counted from the records; community decisions are counted but not listed as local blocks", async () => {
  resetBlocklistCache()
  const o = await readOverview(fake(), { allowlist: true, now: () => NOW })
  assert.equal(o.totals.attacks24h, 2); assert.equal(o.totals.attackers24h, 2)
  assert.equal(o.totals.blocksNow, 1); assert.equal(o.blocks[0].ip, '203.0.113.9'); assert.equal(o.blocks[0].remainingSec, 3 * 3600 + 59 * 60)
  assert.equal(o.totals.blocklist, 2, 'an expired community decision is not counted')
  assert.equal(o.feed[0].label, 'WordPress login brute force'); assert.equal(o.feed[0].countryName, 'Russia'); assert.equal(o.feed[0].blocked, true); assert.equal(o.feed[1].blocked, false)
  assert.deepEqual(o.countries.map(c => c.key).sort(), ['CN', 'RU']); assert.equal(o.hourly.length, 24); assert.equal(o.hourly[23], 1); assert.equal(o.hourly[21], 1)
  assert.equal(o.state, 'probing'); assert.equal(o.actions.allowlist, true)
  assert.doesNotMatch(JSON.stringify(o), /password|token/i)
})

test("the community blocklist is read once and then remembered", async () => {
  resetBlocklistCache()
  const calls: string[] = []
  const c = fake({}, calls)
  await readOverview(c, { allowlist: false, now: () => NOW }); await readOverview(c, { allowlist: false, now: () => NOW + 60_000 })
  assert.equal(calls.filter(x => x.includes('origin=CAPI')).length, 1)
})

test("a block is audited first, then made, then read back; an address already blocked is refused", async () => {
  const log: string[] = []
  const c = fake({}, log)
  const audit = async (a: string) => { log.push(`audit ${a}`) }
  const r = await runAction({ action: 'block', ip: '203.0.113.50', duration: '4h' }, 'admin@example.lan', { client: c, audit, allowlist: null })
  assert.match(r.message, /203\.0\.113\.50 is blocked for 4h/)
  assert.ok(log.indexOf('audit crowdsec.block') < log.findIndex(x => x.startsWith('POST')), 'audit before the change')
  await assert.rejects(() => runAction({ action: 'block', ip: '203.0.113.50', duration: '4h' }, 'a', { client: c, audit, allowlist: null }), (e: any) => e.code === 'already')
  const u = await runAction({ action: 'unblock', ip: '203.0.113.50' }, 'a', { client: c, audit, allowlist: null })
  assert.match(u.message, /no longer blocked/)
})

test("a block CrowdSec did not keep is reported, not claimed", async () => {
  const c = fake({ async post() { return ['1'] } })
  await assert.rejects(() => runAction({ action: 'block', ip: '203.0.113.51', duration: '1h' }, 'a', { client: c, audit: async () => {}, allowlist: null }), (e: any) => e.code === 'not_applied')
})

test("allow-list needs the container; with it, it is audited, applied and the block lifted", async () => {
  await assert.rejects(() => runAction({ action: 'allow', ip: '203.0.113.52' }, 'a', { client: fake(), audit: async () => {}, allowlist: null }), (e: any) => e.code === 'no_guest')
  const log: string[] = []
  const r = await runAction({ action: 'allow', ip: '203.0.113.52' }, 'a', { client: fake({}, log), audit: async a => { log.push(`audit ${a}`) }, allowlist: async ip => { log.push(`allow ${ip}`); return true } })
  assert.match(r.message, /allow-listed/); assert.deepEqual(log.slice(0, 2), ['audit crowdsec.allow', 'allow 203.0.113.52'])
  await assert.rejects(() => runAction({ action: 'allow', ip: '203.0.113.52' }, 'a', { client: fake(), audit: async () => {}, allowlist: async () => false }), (e: any) => e.code === 'not_applied')
})

// ── the install ──────────────────────────────────────────────────────────────
const good: Inspection = { os: 'debian', osVersion: '13', memoryMb: 2048, nginx: true, nginxConfigOk: true, realIpFrom: ['192.0.2.30'], realIpHeader: true, crowdsec: false, apt: true, ip: '192.0.2.38', ours: false, peers: [], addresses: ['192.0.2.38', '100.101.1.5'] }

test("inspection: parsed field by field; a script that did not finish is an error", () => {
  const out = ['CSX1 os debian 13', 'CSX1 mem 2048', 'CSX1 nginx yes', 'CSX1 nginxconfig ok', 'CSX1 realip 192.0.2.30', 'CSX1 realipheader yes', 'CSX1 crowdsec no', 'CSX1 apt yes', 'CSX1 ip 192.0.2.38', 'CSX1 addr 192.0.2.38', 'CSX1 addr 100.101.1.5', 'CSX1 addr $(id)', 'CSX1 evil $(reboot)', 'CSX1 end'].join('\n')
  assert.deepEqual(parseInspect(out), good)
  assert.throws(() => parseInspect('CSX1 os debian 13'), /did not finish/)
  assert.match(inspectScript(), /nginx -T/); assert.doesNotMatch(inspectScript(), /apt-get install|rm -rf/)
})

test("plan: refuses what it cannot do safely, and asks for the proxy only when nginx does not already know it", () => {
  const p = (i: Partial<Inspection>, input: any = { hyperproxAddress: '192.0.2.51' }) => planInstall({ ...good, ...i }, input)
  assert.equal(p({}).refusal, undefined); assert.equal(p({}).addRealIp, null); assert.ok(p({}).steps.length >= 7)
  assert.match(p({ os: 'alpine' }).refusal!, /Debian and Ubuntu/); assert.match(p({ crowdsec: true }).refusal!, /already installed/)
  assert.match(p({ nginx: false }).refusal!, /nginx is not installed/); assert.match(p({ nginxConfigOk: false }).refusal!, /nginx -T fails/)
  assert.match(p({ memoryMb: 512 }).refusal!, /1024 MB/)
  assert.match(p({ realIpFrom: [], realIpHeader: false }).refusal!, /proxy/)
  assert.equal(p({ realIpFrom: [], realIpHeader: false }, { proxyAddress: '192.0.2.30', hyperproxAddress: '192.0.2.51' }).addRealIp, '192.0.2.30')
  assert.match(p({}, { hyperproxAddress: null }).refusal!, /own address/)
})

test("install script: only this container, only nginx's logs, LAN allow-list, Local API for HyperProx's address only; no firewall bouncer, no proxy or router", () => {
  const s = installScript({ addRealIp: '192.0.2.30', hyperproxAddress: '192.0.2.51' })
  assert.match(s, /crowdsec-nginx-bouncer/); assert.doesNotMatch(s, /firewall-bouncer|iptables-bouncer|nftables-bouncer/)
  assert.match(s, /192\.168\.0\.0\/16/); assert.match(s, /100\.64\.0\.0\/10/); assert.match(s, /127\.0\.0\.1/)
  assert.match(s, /crowdsecurity\/wordpress/); assert.match(s, /appsec-virtual-patching/); assert.match(s, /http-cve/); assert.match(s, /base-http-scenarios/)
  assert.match(s, /tcp dport 8080 ip saddr \{ 127\.0\.0\.1, 192\.0\.2\.51 \} accept/); assert.match(s, /tcp dport 8080 drop/)
  assert.match(s, /set_real_ip_from 192\.0\.2\.30;/)
  assert.ok(s.indexOf('cp -a /etc/nginx') < s.indexOf('apt-get install -y -qq crowdsec '), 'configs are backed up before anything changes')
  assert.doesNotMatch(installScript({ addRealIp: null, hyperproxAddress: '192.0.2.51' }), /set_real_ip_from/)
  assert.throws(() => installScript({ addRealIp: '1.2.3.4; reboot', hyperproxAddress: '192.0.2.51' }), /not an IPv4/)
  assert.throws(() => installScript({ addRealIp: null, hyperproxAddress: '$(reboot)' }), /not an IPv4/)
})

test("install result: success needs the login; a failure names the step and the way back; the allow-list proof is read from the output", () => {
  const ok = parseInstall(['CSX1 step bouncer', 'CSX1 login hyperprox', 'CSX1 password abcDEF123456xyz', 'CSX1 backup /root/crowdsec-backup-20261215040000', 'CSX1 ok'].join('\n'), 0)
  assert.equal(ok.ok, true); assert.equal(ok.login, 'hyperprox'); assert.equal(ok.password, 'abcDEF123456xyz')
  const bad = parseInstall(['CSX1 step engine', 'CSX1 failed install crowdsec', 'CSX1 backup /root/crowdsec-backup-20261215040000'].join('\n'), 3)
  assert.equal(bad.ok, false); assert.match(bad.message, /install crowdsec/); assert.match(bad.message, /snapshot/); assert.equal(bad.password, null)
  assert.equal(parseInstall('', 255).ok, false)
  assert.equal(parseAllowlist('CSX1 allowed\n'), true); assert.equal(parseAllowlist('CSX1 notallowed'), false)
  assert.throws(() => allowlistScript("1.2.3.4'; reboot; '"), /not an address/)
})

// ── repository suite: a release CrowdSec has not published yet (Debian 13 "trixie") ──────────────────────────────────
// The real failure (2026-12): packagecloud has no trixie suite, `apt-get update` said "does not have a Release file" and
// the page showed only "Stopped at repository". The repository lines of the real script are run in bash with curl faked.
test("install script: a release with no CrowdSec suite falls back to the newest one for that distribution; one with its own keeps it", () => {
  const s = installScript({ addRealIp: null, hyperproxAddress: '192.0.2.51' })
  const from = s.indexOf('SUITE="${VERSION_CODENAME:-}"'), to = s.indexOf('/etc/apt/sources.list.d/crowdsec.list', from)
  assert.ok(from > 0 && to > from, 'the suite choice is in the script')
  const block = s.slice(from, s.lastIndexOf('\n', s.indexOf('echo "deb [', from)))
  const run = (id: string, codename: string, published: string[]) => {
    // curl is asked for the status code (-w %{http_code}); a suite CrowdSec has not published answers 404.
    const fake = `curl() { for a in "$@"; do case "$a" in */dists/*/InRelease) s=\${a%/InRelease}; s=\${s##*/}; for p in ${published.join(' ')}; do [ "$p" = "$s" ] && { printf 200; return 0; }; done; printf 404; return 0;; esac; done; return 0; }`
    const script = ['LOG=/dev/null', 'fail() { echo "FAILED $1"; exit 3; }', fake, `ID=${id}`, `VERSION_CODENAME=${codename}`, block, 'echo "SUITE $SUITE R $R"'].join('\n')
    return spawnSync('bash', ['-c', script], { encoding: 'utf8' }).stdout
  }
  assert.match(run('debian', 'trixie', ['bullseye', 'bookworm']), /CSX1 suite trixie bookworm\nSUITE bookworm R https:\/\/packagecloud\.io\/crowdsec\/crowdsec\/debian$/m)
  assert.match(run('debian', 'bookworm', ['bookworm']), /^SUITE bookworm /m)
  assert.doesNotMatch(run('debian', 'bookworm', ['bookworm']), /CSX1 suite/)
  assert.match(run('ubuntu', 'jammy', ['jammy', 'noble']), /^SUITE jammy R https:\/\/packagecloud\.io\/crowdsec\/crowdsec\/ubuntu$/m)
  assert.match(run('ubuntu', 'plucky', ['jammy', 'noble']), /CSX1 suite plucky noble/)
  assert.match(run('debian', 'bookworm', []), /FAILED no CrowdSec packages for debian bookworm/, 'the fallback itself missing is a clear failure, not a loop')
  assert.match(run('linuxmint', 'xia', []), /FAILED no CrowdSec packages for linuxmint xia/)
  assert.equal(REPO_FALLBACK_SUITE.debian, 'bookworm'); assert.equal(REPO_FALLBACK_SUITE.ubuntu, 'noble')
})

test("install result: a failure carries what apt said, so the page shows the real error, not only the step", () => {
  const bad = parseInstall(['CSX1 step repository', 'CSX1 failed repository',
    "CSX1 detail E: The repository 'https://packagecloud.io/crowdsec/crowdsec/debian trixie Release' does not have a Release file.",
    'CSX1 backup /root/crowdsec-backup-20261218012610'].join('\n'), 3)
  assert.equal(bad.ok, false); assert.equal(bad.step, 'repository')
  assert.match(bad.message, /Stopped at "repository" \(step: repository\)\. It said: E: The repository .* does not have a Release file\. Every file/)
  assert.deepEqual(bad.detail.length, 1)
  const many = parseInstall(['CSX1 failed install crowdsec', ...Array.from({ length: 9 }, (_, i) => `CSX1 detail line ${i}\u0007`)].join('\n'), 3)
  assert.equal(many.detail.length, 4, 'at most four lines'); assert.ok(many.detail.every(d => /^line \d$/.test(d)), 'control characters are dropped')
  const ok = parseInstall(['CSX1 suite trixie bookworm', 'CSX1 login hyperprox', 'CSX1 password abcDEF123456xyz', 'CSX1 ok'].join('\n'), 0)
  assert.equal(ok.ok, true); assert.deepEqual(ok.suite, ['trixie', 'bookworm']); assert.match(ok.message, /no packages for trixie yet, so its bookworm packages were used/)
  const s = installScript({ addRealIp: null, hyperproxAddress: '192.0.2.51' })
  assert.match(s, /apt-get update -qq >>"\$LOG" 2>&1 \|\| \{ rm -f \/etc\/apt\/sources\.list\.d\/crowdsec\.list; fail "repository"; \}/)
  assert.match(s, /fail\(\) \{ echo "CSX1 failed \$1"; \[ -s "\$LOG" \] && tail -n 4 "\$LOG"/)
  assert.doesNotMatch(s, /cscli machines add[^\n]*\$LOG/, 'the login is never written to the log')
})

// ── plug-in, card, rules ─────────────────────────────────────────────────────
test("the plug-in is registered, keeps its password in the vault and shows totals on the card", async () => {
  resetBlocklistCache()
  assert.ok(findPlugin('crowdsec') && PLUGINS.includes(crowdsecPlugin))
  const pw = crowdsecPlugin.manifest.settings.find(s => s.key === 'password')!
  assert.equal(pw.type, 'secret')
  const o = await readOverview(fake(), { allowlist: true, now: () => NOW })
  const t = tileOf(o)
  assert.equal(t.tone, 'warn', 'an attack in the last 15 minutes is a warning'); assert.match(t.headline, /2 attacks/)
  assert.ok(detailOf(o).tables![0].rows.length === 2)
})

test("rules: reads operator, every change admin and confirmed, tokens refused, the card a viewer read; the confirmation says it in words", () => {
  const P = '/api/plugins/crowdsec'
  assert.equal(requiredRole('GET', `${P}/overview`), 'operator'); assert.equal(requiredRole('POST', `${P}/actions`), 'admin')
  assert.equal(requiredRole('POST', `${P}/install/apply`), 'admin'); assert.equal(requiredRole('POST', `${P}/install/preview`), 'admin'); assert.equal(requiredRole('GET', `${P}/install/options`), 'admin')
  assert.equal(needsConfirm('POST', `${P}/actions`), true); assert.equal(needsConfirm('POST', `${P}/install/apply`), true); assert.equal(needsConfirm('POST', `${P}/install/preview`), false); assert.equal(needsConfirm('GET', `${P}/overview`), false)
  for (const [m, p] of [['GET', `${P}/overview`], ['POST', `${P}/actions`], ['POST', `${P}/install/apply`], ['POST', `${P}/install/preview`], ['GET', `${P}/install/options`]] as const) assert.equal(tokenForbidden(m, p), true, p)
  assert.equal(requiredRole('GET', `${P}/data`), 'viewer')
  const say = (b: any) => describeAction('POST', `${P}/actions`, `${P}/actions`, {}, b)
  assert.match(say({ action: 'block', ip: '203.0.113.5', duration: '7d' }), /^Block 203\.0\.113\.5 for 7 days\?/)
  assert.match(say({ action: 'block', ip: 'x; reboot', duration: '1h' }), /^Block this address for/, 'an odd address is not echoed')
  assert.match(say({ action: 'unblock', ip: '203.0.113.5' }), /^Lift the block on 203\.0\.113\.5\?/)
  assert.match(say({ action: 'allow', ip: '203.0.113.5' }), /^Allow-list 203\.0\.113\.5\?/)
  assert.match(describeAction('POST', `${P}/install/apply`, `${P}/install/apply`, {}, {}), /snapshot/)
})

// ── the routes, with the sign-in the gate would have done ────────────────────
async function app(role: 'operator' | 'admin' | 'viewer', over: any = {}) {
  const f = Fastify()
  f.addHook('preHandler', async (req: any) => { req.session = { role, email: `${role}@example.lan` } })
  const audits: string[] = []
  const saved: Array<Record<string, string>> = []
  const ran: string[] = []
  await f.register(buildCrowdsecRoutes({
    probe: async () => true,
    connection: async () => ({ client: fake({}, ran), url: 'http://site.example.lan:8080', guest: { node: 'node-a', vmid: 138 } }),
    audit: async a => { audits.push(a) },
    sites: async () => [{ id: 's1', name: 'Example', vmid: 138, node: 'node-a' } as any],
    run: async (_s, script) => { ran.push(script.slice(0, 20)); return { code: 0, output: script.includes('allowlists check') ? 'CSX1 allowed' : ['CSX1 os debian 13', 'CSX1 mem 2048', 'CSX1 nginx yes', 'CSX1 nginxconfig ok', 'CSX1 realip 192.0.2.30', 'CSX1 realipheader yes', 'CSX1 crowdsec no', 'CSX1 apt yes', 'CSX1 ip 192.0.2.38', 'CSX1 end'].join('\n') } },
    ownAddress: () => '192.0.2.51', saveSettings: async v => { saved.push(v) }, now: () => NOW, ...over,
  }), { prefix: '/api/plugins/crowdsec' })
  return { f, audits, saved, ran }
}

test("routes: a viewer is refused, an operator reads but cannot act, an admin acts", async () => {
  resetBlocklistCache()
  const v = await app('viewer'); assert.equal((await v.f.inject({ method: 'GET', url: '/api/plugins/crowdsec/overview' })).statusCode, 403)
  const o = await app('operator')
  assert.equal((await o.f.inject({ method: 'GET', url: '/api/plugins/crowdsec/overview' })).statusCode, 200)
  assert.equal((await o.f.inject({ method: 'POST', url: '/api/plugins/crowdsec/actions', payload: { action: 'block', ip: '203.0.113.7', duration: '1h' } })).statusCode, 403)
  const a = await app('admin')
  const r = await a.f.inject({ method: 'POST', url: '/api/plugins/crowdsec/actions', payload: { action: 'block', ip: '203.0.113.7', duration: '1h' } })
  assert.equal(r.statusCode, 200, r.body); assert.deepEqual(a.audits, ['crowdsec.block'])
  const local = await a.f.inject({ method: 'POST', url: '/api/plugins/crowdsec/actions', payload: { action: 'block', ip: '192.168.1.1', duration: '1h' } })
  assert.equal(local.statusCode, 400); assert.equal(local.json().code, 'local_address')
})

test("routes: not connected says how to connect; preview then apply installs once, proves the login, then keeps it in the vault", async () => {
  const none = await app('admin', { connection: async () => null })
  assert.equal((await none.f.inject({ method: 'GET', url: '/api/plugins/crowdsec/overview' })).json().code, 'not_connected')
  const a = await app('admin')
  assert.equal((await a.f.inject({ method: 'POST', url: '/api/plugins/crowdsec/install/preview', payload: { site: 'nope' } })).statusCode, 404)
  const pv = await a.f.inject({ method: 'POST', url: '/api/plugins/crowdsec/install/preview', payload: { site: 's1' } })
  assert.equal(pv.statusCode, 200, pv.body); const plan = pv.json().data; assert.ok(plan.planId); assert.equal(plan.refusal, null); assert.ok(plan.steps.length >= 7)
  assert.equal((await a.f.inject({ method: 'POST', url: '/api/plugins/crowdsec/install/apply', payload: { planId: 'unknown' } })).json().code, 'plan_expired')
  // The made-up container answers the install with a failure first: nothing is saved.
  const failing = await app('admin', { run: async (_s: any, sc: string) => ({ code: 3, output: sc.includes('CSX1 step') ? 'CSX1 step engine\nCSX1 failed install crowdsec' : ['CSX1 os debian 13', 'CSX1 mem 2048', 'CSX1 nginx yes', 'CSX1 nginxconfig ok', 'CSX1 realip 192.0.2.30', 'CSX1 realipheader yes', 'CSX1 crowdsec no', 'CSX1 apt yes', 'CSX1 ip 192.0.2.38', 'CSX1 end'].join('\n') }) })
  const p2 = (await failing.f.inject({ method: 'POST', url: '/api/plugins/crowdsec/install/preview', payload: { site: 's1' } })).json().data.planId
  const bad = await failing.f.inject({ method: 'POST', url: '/api/plugins/crowdsec/install/apply', payload: { planId: p2 } })
  assert.equal(bad.statusCode, 502); assert.deepEqual(failing.saved, []); assert.deepEqual(failing.audits, ['crowdsec.install'])
  assert.doesNotMatch(bad.body, /password"\s*:\s*"[^n]/)
})

// ── review fixes ─────────────────────────────────────────────────────────────
test("never blocked: every spelling of loopback, private, mapped, unique-local, link-local and Tailscale addresses", () => {
  for (const ip of ['::1', '0:0:0:0:0:0:0:1', '0000:0000:0000:0000:0000:0000:0000:0001', '::ffff:10.1.2.3', '::ffff:a01:203', '0:0:0:0:0:ffff:c0a8:101', '::ffff:192.168.1.1', '::ffff:8.8.8.8', 'fc00::1', 'fd12:3456::9', 'fe80::1', 'FE80:0:0:0:1:2:3:4', 'febf::1', 'ff02::1', '::', '100.64.0.1', '100.127.255.255', '10.0.0.1', '172.16.5.5', '172.31.0.1', '192.168.0.1', '127.0.0.2', '0.0.0.0', '224.0.0.1', 'not an address', '']) assert.equal(isLocalAddress(ip), true, ip)
  for (const ip of ['203.0.113.5', '8.8.8.8', '172.15.0.1', '172.32.0.1', '100.63.255.255', '100.128.0.1', '2001:db8::1', '2606:4700::1', 'fec0::1']) assert.equal(isLocalAddress(ip), false, ip)
  assert.throws(() => parseAction({ action: 'block', ip: '0:0:0:0:0:0:0:1', duration: '1h' }), (e: any) => e.code === 'local_address')
  assert.throws(() => parseAction({ action: 'block', ip: '::ffff:192.168.1.9', duration: '1h' }), (e: any) => e.code === 'local_address')
})

test("install script order and rollback: firewall rule before the Local API opens, backups first, restore on every failure, login file kept, key pinned", () => {
  const s = installScript({ addRealIp: '192.0.2.30', hyperproxAddress: '192.0.2.51' })
  const at = (t: string) => { const i = s.indexOf(t); assert.ok(i >= 0, t); return i }
  assert.ok(at('nft -f /etc/nftables-crowdsec-lapi.nft') < at("listen_uri: 0.0.0.0"), 'rule first')
  assert.ok(at('cp -a /etc/nginx "$BK/nginx"') < at('apt-get install -y -qq crowdsec '), 'backups first')
  assert.ok(at('cp -p /etc/crowdsec/config.yaml "$BK/config.yaml"') < at("listen_uri: 0.0.0.0"))
  assert.match(s, /fail\(\) \{[^\n]*restore;/); assert.match(s, /restore\(\) \{/)
  assert.match(s, /crowdsec_nginx\.conf/); assert.match(s, /nginx -t >\/dev\/null 2>&1 \|\| fail "nginx test after bouncer"/); assert.match(s, /nginx test after real address/)
  assert.match(s, /nft delete table inet crowdsec_lapi/)
  const afterRestore = s.slice(s.indexOf('machines add'))
  assert.doesNotMatch(afterRestore, /rm -f \/root\/\.hyperprox-lapi\.yaml/, 'the login file is removed only by the cleanup, after HyperProx stored it')
  assert.match(cleanupScript(), /rm -f \/root\/\.hyperprox-lapi\.yaml/)
  assert.match(s, new RegExp(REPO_KEY_FPR)); assert.doesNotMatch(s, /\| *bash/); assert.doesNotMatch(s, /install\.crowdsec\.net/); assert.match(s, /signed-by=\/etc\/apt\/keyrings\/crowdsec\.gpg/)
  assert.match(reconnectScript({ hyperproxAddress: '192.0.2.77' }), /cscli machines delete hyperprox/); assert.match(reconnectScript({ hyperproxAddress: '192.0.2.77' }), /cscli machines add hyperprox/); assert.doesNotMatch(reconnectScript({ hyperproxAddress: '192.0.2.77' }), /apt-get/)
})

test("plan: an install HyperProx made earlier is a Reconnect, someone else's CrowdSec is still refused", () => {
  const r = planInstall({ ...good, crowdsec: true, ours: true }, { hyperproxAddress: '192.0.2.51' })
  assert.equal(r.refusal, undefined); assert.equal(r.reconnect, true)
  assert.match(planInstall({ ...good, crowdsec: true, ours: false }, { hyperproxAddress: '192.0.2.51' }).refusal!, /already installed/)
  assert.equal(parseInspect(['CSX1 crowdsec yes', 'CSX1 ours yes', 'CSX1 end'].join('\n')).ours, true)
})

const INSPECT_OK = ['CSX1 os debian 13', 'CSX1 mem 2048', 'CSX1 nginx yes', 'CSX1 nginxconfig ok', 'CSX1 realip 192.0.2.30', 'CSX1 realipheader yes', 'CSX1 crowdsec no', 'CSX1 apt yes', 'CSX1 ip 192.0.2.38', 'CSX1 end'].join('\n')
const INSTALL_OK = ['CSX1 step machine', 'CSX1 login hyperprox', 'CSX1 password abcDEF123456xyz', 'CSX1 backup /root/crowdsec-backup-20261215040000', 'CSX1 ok'].join('\n')

test("routes: a failed proof stores nothing and keeps the login file; a good one stores it and only then removes the file", async () => {
  const log: string[] = []
  const run = async (_s: any, sc: string) => { const k = sc.includes('CSX1 cleaned') ? 'cleanup' : sc.includes('machines add') ? 'install' : 'inspect'; log.push(k); return { code: 0, output: k === 'install' ? INSTALL_OK : k === 'cleanup' ? 'CSX1 cleaned' : INSPECT_OK } }
  const bad = await app('admin', { run, prove: async () => { throw new Error('refused') }, saveSettings: async () => { log.push('save') } })
  const pid = (await bad.f.inject({ method: 'POST', url: '/api/plugins/crowdsec/install/preview', payload: { site: 's1' } })).json().data.planId
  const r = await bad.f.inject({ method: 'POST', url: '/api/plugins/crowdsec/install/apply', payload: { planId: pid } })
  assert.equal(r.statusCode, 502); assert.equal(r.json().code, 'proof_failed'); assert.match(r.json().error, /Reconnect/)
  assert.deepEqual(log, ['inspect', 'install'], 'no save, no cleanup'); assert.doesNotMatch(r.body, /abcDEF123456xyz/)
  log.length = 0
  const good2 = await app('admin', { run, prove: async () => { log.push('prove') }, saveSettings: async () => { log.push('save') } })
  const p2 = (await good2.f.inject({ method: 'POST', url: '/api/plugins/crowdsec/install/preview', payload: { site: 's1' } })).json().data.planId
  assert.equal((await good2.f.inject({ method: 'POST', url: '/api/plugins/crowdsec/install/apply', payload: { planId: p2 } })).statusCode, 200)
  assert.deepEqual(log, ['inspect', 'inspect', 'install', 'prove', 'save', 'cleanup'].filter((x, i) => !(i === 1)), 'proof, then save, then cleanup')
})

test("routes: Reconnect for an existing install, and the caller can give HyperProx's address", async () => {
  const seen: string[] = []
  const run = async (_s: any, sc: string) => { seen.push(sc); return { code: 0, output: sc.includes('machines add') ? ['CSX1 login hyperprox', 'CSX1 password abcDEF123456xyz', 'CSX1 ok'].join('\n') : sc.includes('cleaned') ? 'CSX1 cleaned' : ['CSX1 os debian 13', 'CSX1 mem 2048', 'CSX1 nginx yes', 'CSX1 nginxconfig ok', 'CSX1 crowdsec yes', 'CSX1 ours yes', 'CSX1 apt yes', 'CSX1 ip 192.0.2.38', 'CSX1 end'].join('\n') } }
  const a = await app('admin', { run, prove: async () => {} })
  const pv = (await a.f.inject({ method: 'POST', url: '/api/plugins/crowdsec/install/preview', payload: { site: 's1', hyperproxAddress: '192.0.2.77' } })).json().data
  assert.equal(pv.reconnect, true); assert.equal(pv.hyperproxAddress, '192.0.2.77')
  assert.equal((await a.f.inject({ method: 'POST', url: '/api/plugins/crowdsec/install/apply', payload: { planId: pv.planId } })).statusCode, 200)
  assert.ok(seen.some(x => x.includes('machines delete')) && !seen.some(x => x.includes('apt-get install')))
  assert.equal((await a.f.inject({ method: 'POST', url: '/api/plugins/crowdsec/install/preview', payload: { site: 's1', hyperproxAddress: 'x;reboot' } })).statusCode, 400)
  const fresh = await app('admin')
  const p3 = (await fresh.f.inject({ method: 'POST', url: '/api/plugins/crowdsec/install/preview', payload: { site: 's1', hyperproxAddress: '192.0.2.77' } })).json().data
  assert.equal(p3.hyperproxAddress, '192.0.2.77'); assert.ok(p3.steps.some((x: string) => x.includes('192.0.2.77')))
})

test("the detail read is operator, never a token's, and the card stays a viewer read", () => {
  const P = '/api/plugins/crowdsec'
  assert.equal(requiredRole('GET', `${P}/detail`), 'operator'); assert.equal(tokenForbidden('GET', `${P}/detail`), true); assert.equal(requiredRole('GET', `${P}/data`), 'viewer')
})

// ── second review ────────────────────────────────────────────────────────────
test("rollback removes only what this run created: an existing real-address file is never deleted; made files and a created nftables.conf are", () => {
  const s = installScript({ addRealIp: '192.0.2.30', hyperproxAddress: '192.0.2.51' })
  const restore = s.slice(s.indexOf('restore() {'), s.indexOf('fail() {'))
  assert.doesNotMatch(restore, /00-hyperprox-realip\.conf/, 'restore never names a file it may not have made')
  assert.doesNotMatch(restore, /rm -f[^\n]*nftables-crowdsec-lapi\.nft/)
  assert.match(restore, /for F in \$MADE; do rm -f -- "\$F"; done/)
  const i = (t: string) => { const k = s.indexOf(t); assert.ok(k >= 0, t); return k }
  assert.ok(i('[ -e /etc/nginx/conf.d/00-hyperprox-realip.conf ] && fail "exists realip"') < i('made /etc/nginx/conf.d/00-hyperprox-realip.conf'), 'tracked only after the exists check')
  assert.ok(i('made /etc/nftables-crowdsec-lapi.nft') > i('fail "exists firewall rule file"'))
  assert.match(s, /\[ -f \/etc\/nftables\.conf \] \|\| \{ made \/etc\/nftables\.conf;/)
  assert.match(s, /made \/root\/\.hyperprox-lapi\.yaml/)
  assert.match(restore, /\[ -e "\$BK\/nginx\/conf\.d\/crowdsec_nginx\.conf" \] \|\| rm -f/, 'the bouncer conf is removed only if it was not there before')
})

test("reconnect rewrites the Local API rule it installed for the new address, loads it, and only then makes the login", () => {
  const s = reconnectScript({ hyperproxAddress: '192.0.2.77' })
  assert.match(s, /grep -q 'table inet crowdsec_lapi'/); assert.match(s, /saddr \{ 127\.0\.0\.1, 192\.0\.2\.77 \}/)
  assert.ok(s.indexOf('nft -f /etc/nftables-crowdsec-lapi.nft.new') < s.indexOf('machines add'), 'rule first, login after (the proof is the retry)')
  assert.match(s, /fail "firewall rule"/); assert.doesNotMatch(s, /apt-get/)
  assert.throws(() => reconnectScript({ hyperproxAddress: '1.2.3.4; reboot' }), /not an IPv4/)
})

test("a leftover login file is logged, audited and shown as a warning", async () => {
  const audits: Array<[string, any]> = []
  const run = async (_s: any, sc: string) => ({ code: 0, output: sc.includes('cleanupfailed') ? 'CSX1 cleanupfailed' : sc.includes('machines add') ? INSTALL_OK : INSPECT_OK })
  const a = await app('admin', { run, prove: async () => {}, audit: async (x: string, d: any) => { audits.push([x, d]) } })
  const pid = (await a.f.inject({ method: 'POST', url: '/api/plugins/crowdsec/install/preview', payload: { site: 's1' } })).json().data.planId
  const r = await a.f.inject({ method: 'POST', url: '/api/plugins/crowdsec/install/apply', payload: { planId: pid } })
  assert.equal(r.statusCode, 200); assert.match(r.json().data.warning, /could not be removed/)
  assert.equal(audits.find(x => x[0] === 'crowdsec.install.done')![1].loginFileLeft, true)
  assert.equal(parseCleanup('CSX1 cleaned\n'), true); assert.equal(parseCleanup('CSX1 cleanupfailed'), false)
  assert.match(cleanupScript(), /cleanupfailed/)
  const ok = await app('admin', { run: async (_s: any, sc: string) => ({ code: 0, output: sc.includes('cleanupfailed') ? 'CSX1 cleaned' : sc.includes('machines add') ? INSTALL_OK : INSPECT_OK }), prove: async () => {} })
  const p2 = (await ok.f.inject({ method: 'POST', url: '/api/plugins/crowdsec/install/preview', payload: { site: 's1' } })).json().data.planId
  assert.equal((await ok.f.inject({ method: 'POST', url: '/api/plugins/crowdsec/install/apply', payload: { planId: p2 } })).json().data.warning, null)
})

// ── Protected sites ──────────────────────────────────────────────────────────
const DAY = 86_400
const mAlert = (machine: string, secAgo: number, o: any = {}) => alert({ machine_id: machine, start_at: iso(secAgo), id: Math.floor(Math.random() * 1e6), ...o })
const LABELS = JSON.stringify({ 'machine-a': { name: 'Site A', guest: 'node-a:101', method: 'nginx bouncer' }, 'machine-b': { name: 'Site B', guest: 'node-b:102', method: '' }, 'machine-c': { name: 'Site C', guest: '', method: 'Apache blocklist' } })

test("sites: several machines, one unmapped; counts, top attacks, bans and status come from the alerts", () => {
  const week = [
    mAlert('machine-a', 60), mAlert('machine-a', 120), mAlert('machine-a', 300, { scenario: 'crowdsecurity/http-cve-probing' }),
    mAlert('machine-b', 3600),
    mAlert('0123456789abcdef0123456789abcdef', 600), mAlert('0123456789abcdef0123456789abcdef', 3 * DAY),
  ]
  const blocks: any[] = [{ machine: 'machine-a' }, { machine: 'machine-a' }, { machine: '' }]
  const sites = deriveSites({ week, blocks, now: NOW, labels: parseSiteLabels(LABELS), localGuest: 'node-a:101' })
  const by = Object.fromEntries(sites.map(s => [s.machine, s]))
  assert.equal(sites[0].machine, 'machine-a', 'the local site comes first')
  assert.equal(by['machine-a'].local, true); assert.equal(by['machine-a'].name, 'Site A'); assert.equal(by['machine-a'].status, 'protected')
  assert.equal(by['machine-a'].attacks24h, 3); assert.equal(by['machine-a'].bans, 2); assert.equal(by['machine-a'].method, 'nginx bouncer')
  assert.deepEqual(by['machine-a'].scenarios.map(x => [x.label, x.count]), [['WordPress login brute force', 2], ['Known-exploit (CVE) probe', 1]])
  assert.equal(by['machine-a'].lastSeen, iso(60))
  assert.equal(by['machine-b'].status, 'watching', 'seen, but no blocking method set'); assert.equal(by['machine-b'].method, null)
  const raw = by['0123456789abcdef0123456789abcdef']
  assert.equal(raw.named, false); assert.equal(raw.name, '01234567…', 'an unmapped machine shows its id, shortened'); assert.equal(raw.attacks24h, 1); assert.equal(raw.status, 'watching')
  assert.equal(by['machine-c'].lastSeen, null, 'mapped but never seen is still listed')
})

test("sites: the local site is listed with zero alerts; no alerts in 7 days is quiet, not down", () => {
  const none = deriveSites({ week: [], blocks: [], now: NOW, labels: new Map(), localGuest: 'node-a:101' })
  assert.equal(none.length, 1); assert.equal(none[0].local, true); assert.equal(none[0].guest, 'node-a:101'); assert.equal(none[0].attacks24h, 0); assert.equal(none[0].status, 'quiet'); assert.equal(none[0].lastSeen, null)
  assert.equal(deriveSites({ week: [], blocks: [], now: NOW, labels: new Map(), localGuest: null }).length, 0, 'no connection to a container, no invented site')
  const old = deriveSites({ week: [mAlert('machine-a', 8 * DAY)], blocks: [], now: NOW, labels: parseSiteLabels(LABELS) })
  assert.equal(old.find(s => s.machine === 'machine-a')!.status, 'protected', 'last alert 8 days ago, blocking method set: still protected')
  assert.equal(old.find(s => s.machine === 'machine-a')!.method, 'nginx bouncer', 'the method is still shown')
  const edge = deriveSites({ week: [mAlert('machine-a', 6 * DAY)], blocks: [], now: NOW, labels: parseSiteLabels(LABELS) })
  assert.equal(edge.find(s => s.machine === 'machine-a')!.status, 'protected'); assert.equal(edge.find(s => s.machine === 'machine-a')!.attacks24h, 0)
})

test("sites: the connected site is one card, merged with its own named machine; no label means no guess", () => {
  const week = [mAlert('machine-a', 60), mAlert('machine-a', 120), mAlert('machine-b', 90)]
  const merged = deriveSites({ week, blocks: [], now: NOW, labels: parseSiteLabels(LABELS), localGuest: ' Node-A:101 ' })
  assert.equal(merged.filter(s => s.local).length, 1); assert.equal(merged.some(s => s.machine === 'local'), false, 'no synthetic card beside it')
  assert.equal(merged[0].machine, 'machine-a'); assert.equal(merged[0].name, 'Site A'); assert.equal(merged[0].attacks24h, 2)
  assert.equal(merged.length, 3)
  const none = deriveSites({ week: [mAlert('0123456789abcdef0123456789abcdef', 60)], blocks: [], now: NOW, labels: new Map(), localGuest: 'node-a:101' })
  assert.equal(none.length, 2, 'one unmapped machine with alerts and a silent local site: both kept')
  assert.equal(none.find(s => s.local)!.attacks24h, 0); assert.equal(none.find(s => !s.local)!.attacks24h, 1)
})

test("sites: simulated (watch-only) decisions are 'would have banned', never a real ban or a total", async () => {
  const sim = (o: any = {}) => ({ ...o, simulated: true })
  const week = [mAlert('machine-a', 60)]
  const blocks: any[] = [{ machine: 'machine-a', simulated: true }, { machine: 'machine-a', simulated: false }, { machine: 'machine-b', simulated: true }]
  const by = Object.fromEntries(deriveSites({ week, blocks, now: NOW, labels: parseSiteLabels(LABELS) }).map(s => [s.machine, s]))
  assert.equal(by['machine-a'].bans, 1); assert.equal(by['machine-a'].wouldBan, 1)
  assert.equal(by['machine-b'].bans, 0); assert.equal(by['machine-b'].wouldBan, 1)
  resetBlocklistCache()
  const dec = { duration: '3h59m0s', origin: 'crowdsec', scenario: 'crowdsecurity/http-probing', scope: 'Ip', type: 'ban', value: '203.0.113.50' }
  const base = fake()
  const lapi: LapiClient = { ...base, async get(p: string, ...r: any[]) {
    if (p.startsWith('/v1/alerts?origin=crowdsec')) return [mAlert('machine-a', 60, sim({ source: { ip: '203.0.113.50', scope: 'Ip', value: '203.0.113.50' }, decisions: [dec] })), mAlert('machine-a', 70, { source: { ip: '203.0.113.51', scope: 'Ip', value: '203.0.113.51' }, decisions: [{ ...dec, value: '203.0.113.51', simulated: true }] })]
    return (base.get as any)(p, ...r)
  } }
  const o = await readOverview(lapi, { allowlist: false, now: () => NOW, sites: LABELS })
  assert.equal(o.totals.blocksNow, 0, 'simulated decisions are not blocks')
  assert.deepEqual(o.blocks.map(b => b.simulated), [true, true])
  assert.equal(o.sites.find(s => s.machine === 'machine-a')!.bans, 0); assert.equal(o.sites.find(s => s.machine === 'machine-a')!.wouldBan, 2)
})

test("sites: a bad setting never breaks the page", () => {
  for (const raw of ['', 'not json', '[]', '"x"', '{"__proto__": 1, "bad id!": {"name":"x"}}']) assert.equal(parseSiteLabels(raw).size, 0, raw)
  assert.equal(parseSiteLabels('{"m1":{"name":"  A\\nB  ","method":7}}').get('m1')!.name, 'A B')
})

test("overview: carries the sites, reads a 7-day window, and still answers if that read fails", async () => {
  resetBlocklistCache()
  const base = fake()
  const calls: string[] = []
  const lapi: LapiClient = { ...base, async get(p: string, ...r: any[]) {
    calls.push(p)
    if (p.includes('since=168h')) return [mAlert('machine-a', 3 * DAY), mAlert('machine-b', 100)]
    if (p.startsWith('/v1/alerts?origin=crowdsec')) return [mAlert('machine-a', 60), mAlert('machine-b', 100, { decisions: [] })]
    return (base.get as any)(p, ...r)
  } }
  const o = await readOverview(lapi, { allowlist: true, now: () => NOW, sites: LABELS, localGuest: 'node-a:101' })
  assert.ok(calls.some(c => c.includes('since=168h')))
  assert.equal(o.sites.find(s => s.machine === 'machine-a')!.name, 'Site A'); assert.equal(o.feed[0].machine, 'machine-a')
  assert.equal(o.sites.find(s => s.machine === 'machine-a')!.bans, 1)
  resetBlocklistCache()
  const broken: LapiClient = { ...lapi, async get(p: string, ...r: any[]) { if (p.includes('since=168h')) throw new Error('boom'); return (lapi.get as any)(p, ...r) } }
  const o2 = await readOverview(broken, { allowlist: false, now: () => NOW, sites: LABELS })
  assert.ok(o2.sites.some(s => s.machine === 'machine-a'))
})

test("routes: naming a site is admin only, confirmed, audited before it is saved, and read back", async () => {
  const P = '/api/plugins/crowdsec'
  assert.equal(requiredRole('POST', `${P}/sites`), 'admin'); assert.equal(needsConfirm('POST', `${P}/sites`), true); assert.equal(tokenForbidden('POST', `${P}/sites`), true)
  assert.match(describeAction('POST', `${P}/sites`, `${P}/sites`, {}, { name: 'Site A<b>', method: 'nginx' }), /^Save the name "Site Ab"/)
  let stored: Record<string, string> = {}
  const order: string[] = []
  const mk = async (role: 'operator' | 'admin') => app(role, { settings: async () => stored, saveSettings: async (v: Record<string, string>) => { order.push('save'); stored = { ...stored, ...v } }, audit: async (a: string) => { order.push(a) } })
  const op = await mk('operator')
  assert.equal((await op.f.inject({ method: 'POST', url: `${P}/sites`, payload: { machine: 'machine-a', name: 'Site A' } })).statusCode, 403)
  const a = await mk('admin')
  for (const bad of [{ machine: 'x y', name: 'A' }, { machine: 'local', name: 'A' }, { machine: 'm1', name: '' }, { machine: 'm1', name: 'x'.repeat(61) }, { machine: 'm1', name: 'A', guest: 'a b' }]) assert.equal((await a.f.inject({ method: 'POST', url: `${P}/sites`, payload: bad })).statusCode, 400, JSON.stringify(bad))
  assert.deepEqual(order, [])
  const r = await a.f.inject({ method: 'POST', url: `${P}/sites`, payload: { machine: 'machine-a', name: 'Site A', guest: 'node-a:101', method: 'nginx bouncer' } })
  assert.equal(r.statusCode, 200, r.body); assert.deepEqual(order, ['crowdsec.site.name', 'save'])
  assert.deepEqual(parseSiteLabels(stored.sites).get('machine-a'), { name: 'Site A', guest: 'node-a:101', method: 'nginx bouncer', hosts: [] })
  await a.f.inject({ method: 'POST', url: `${P}/sites`, payload: { machine: 'machine-b', name: 'Site B' } })
  assert.equal(parseSiteLabels(stored.sites).size, 2, 'a second name keeps the first')
  await a.f.inject({ method: 'POST', url: `${P}/sites`, payload: { machine: 'machine-a', name: 'Site A', hosts: 'Shop.example.com, bad host!, shop.example.com' } })
  assert.deepEqual(parseSiteLabels(stored.sites).get('machine-a')?.hosts, ['shop.example.com', 'bad'])
})

// ── per website, and the look inside a bare container ────────────────────────
const alertAt = (id: number, host: string | null, opts: Record<string, unknown> = {}) => ({
  id, machine_id: 'proxy1', scenario: 'crowdsecurity/http-probing', start_at: iso(60 * id), source: { ip: '203.0.113.9', cn: 'RU' },
  events: host === null ? [{ meta: [{ key: 'http_path', value: '/x' }] }] : [{ meta: [{ key: 'http_path', value: '/x' }, { key: 'target_fqdn', value: host }] }],
  decisions: [{ duration: '4h', origin: 'crowdsec' }], ...opts,
})

test("hosts: alerts are grouped by target_fqdn, busiest first; no meta goes under 'unknown host'", () => {
  assert.equal(alertHost(alertAt(1, 'WWW.Example.com:443')), 'www.example.com')
  assert.equal(alertHost(alertAt(1, null)), ''); assert.equal(alertHost({}), ''); assert.equal(alertHost({ events: [{ meta: 'bad' }, null] }), '')
  assert.equal(alertHost({ events: [{ meta: [{ key: 'http_host', value: 'b.example.com' }] }] }), 'b.example.com')
  const r = hostStats([alertAt(1, 'a.example.com'), alertAt(2, 'b.example.com'), alertAt(3, 'b.example.com', { decisions: [] }), alertAt(4, null)], NOW)
  assert.deepEqual(r.hosts.map(h => [h.name, h.attacks24h, h.bans]), [['b.example.com', 2, 1], ['a.example.com', 1, 1], ['unknown host', 1, 1]])
  assert.equal(r.hosts[0].top?.count, 2); assert.equal(r.hosts[0].lastAttack, iso(120)); assert.equal(r.more, 0)
  assert.deepEqual(parseHosts('A.example.com, b.example.com  a.example.com;rm -rf'), ['a.example.com', 'b.example.com'])
})

test("hosts: a site's saved names pick up what the proxy saw aimed at them", () => {
  const labels = new Map([['site1', { name: 'Shop', guest: '', method: '', hosts: ['shop.example.com'] }]])
  const week = [alertAt(1, 'shop.example.com'), alertAt(2, 'shop.example.com'), alertAt(3, 'www.example.com'), { ...alertAt(4, null), machine_id: 'site1' }]
  const v = deriveSites({ week, blocks: [], now: NOW, labels })
  const proxy = v.find(x => x.machine === 'proxy1')!, shop = v.find(x => x.machine === 'site1')!
  assert.deepEqual(proxy.hosts.map(h => h.host), ['shop.example.com', 'www.example.com']); assert.equal(shop.seenAtProxy, 2); assert.equal(proxy.seenAtProxy, null)
})

test("inspection without awk: POSIX sh only, and a missing tool cannot hide the end line", () => {
  const sc = inspectScript()
  assert.doesNotMatch(sc, /\bawk\b|\bgawk\b|\bmawk\b/)
  const out = ['CSX1 os debian 13', 'CSX1 mem 0', 'CSX1 nginx yes', 'CSX1 nginxconfig ok', 'CSX1 crowdsec no', 'CSX1 apt yes', 'CSX1 ip ', 'CSX1 end'].join('\n')
  const r = parseInspect(out); assert.equal(r.ip, null); assert.equal(r.memoryMb, 0); assert.equal(r.nginx, true)
  assert.equal(planInstall(r, { hyperproxAddress: '192.0.2.20', proxyAddress: '192.0.2.30' }).refusal, 'The container has no address HyperProx can reach it on.')
})

test("inspection errors say what was seen, never a bare 'did not answer'", () => {
  assert.throws(() => parseInspect(''), /did not finish\. The container printed nothing/)
  assert.throws(() => parseInspect('CSX1 os debian 13\nCSX1 nginx yes'), /stopped after "nginx yes"/)
  assert.throws(() => parseInspect('sh: 1: awk: not found'), /said: sh: 1: awk: not found/)
})

test("preview route: a container that does not finish gets its reason and exit code; a thrown error carries its text", async () => {
  const P = '/api/plugins/crowdsec'
  const a = await app('admin', { run: async () => ({ code: 127, output: 'CSX1 os debian 13\nsh: awk: not found' }) })
  const r1 = await a.f.inject({ method: 'POST', url: `${P}/install/preview`, payload: { site: 's1' } })
  assert.equal(r1.statusCode, 502); assert.match(r1.body, /said: sh: awk: not found/); assert.match(r1.body, /exited with code 127/)
  const b = await app('admin', { run: async () => { throw new Error('ssh to the node timed out') } })
  const r2 = await b.f.inject({ method: 'POST', url: `${P}/install/preview`, payload: { site: 's1' } })
  assert.match(r2.body, /CrowdSec did not answer: ssh to the node timed out/)
  const o = await a.f.inject({ method: 'GET', url: `${P}/install/options` }); assert.match(o.body, /"hyperproxAddress":"192\.0\.2\.51"/)
})

test("inspection: a failed push is reported plainly, not as missing tools", () => {
  assert.throws(() => parseInspect("can only push files to a running CT", 255), (e: Error) => /could not run the look inside the container: can only push files to a running CT/.test(e.message) && !/POSIX/.test(e.message))
  assert.throws(() => parseInspect("", 255), /it gave no reason/)
  assert.throws(() => parseInspect("CSX1 os debian 13\nCSX1 nginx yes", 1), /stopped after/)
})

test("liveNodeOf: the node the container is on now wins over the recorded one", async () => {
  const { liveNodeOf } = await import("../src/lib/site-metrics/collector")
  const res = [{ type: "lxc", vmid: 426, node: "nodeb" }, { type: "qemu", vmid: 500, node: "nodec" }]
  assert.equal(liveNodeOf(res, 426, "nodea"), "nodeb")
  assert.equal(liveNodeOf(res, 500, "nodea"), "nodea")
  assert.equal(liveNodeOf(null, 426, "nodea"), "nodea")
})

// ── 2026-12-18: the keyring apt could not read, and the proxy HyperProx finds by itself ─────────────────────────────
// HyperProx runs with umask 077; the install shell inherited it and wrote the keyring 0600. apt checks signatures as
// _apt, could not read it, and called CrowdSec's repository "not signed". The real key and list lines run here in bash,
// under umask 077, with a stale 0600 keyring from an earlier run; only the paths are moved into a temp folder.
test("keyring: written 0644 under HyperProx's umask 077, a stale 0600 one is repaired, the list too", () => {
  const s = installScript({ addRealIp: null, hyperproxAddress: '10.20.0.51' })
  assert.ok(s.indexOf('umask 022') > 0 && s.indexOf('umask 022') < s.indexOf('mkdir -p "$BK"'), 'umask before anything is written')
  assert.ok(s.indexOf(`[ -f ${KEYRING} ] && chmod 0644 ${KEYRING}`) < s.indexOf('apt-get update'), 'a stale keyring is repaired before the first apt update')
  assert.match(s, /install -m 0644 "\$T\/key\.gpg" \/etc\/apt\/keyrings\/crowdsec\.gpg/); assert.match(s, /install -m 0644 "\$T\/crowdsec\.list" \/etc\/apt\/sources\.list\.d\/crowdsec\.list/)
  assert.doesNotMatch(s, /cp "\$T\/key\.gpg"/); assert.doesNotMatch(s, /> \/etc\/apt\/sources\.list\.d\/crowdsec\.list/)
  assert.doesNotMatch(s, /InRelease" 2>>"\$LOG"/, 'the suite probe\'s 404 is never written to the log the page shows')
  const d = mkdtempSync(join(tmpdir(), 'hpx-cs-')), apt = join(d, 'apt')
  const lines = s.split('\n'), head = lines.slice(0, lines.indexOf('umask 022') + 1)
  const body = s.slice(s.indexOf('step repository'), s.indexOf('apt-get update -qq >>"$LOG" 2>&1 || { rm -f'))
    .replace('apt-get update -qq >>"$LOG" 2>&1 || fail "apt update"', ':').replace(/apt-get install[^\n]*/, ':').replace('. /etc/os-release', 'ID=debian VERSION_CODENAME=trixie')
    .split('/etc/apt').join(apt)
  const fakes = [`LOG=${d}/log`, 'fail() { echo "FAILED $1"; exit 3; }', 'step() { :; }',
    'curl() { o=""; w=""; while [ $# -gt 0 ]; do case "$1" in -o) o=$2; shift;; -w) w=1;; esac; shift; done; if [ -n "$w" ]; then printf 404; return 0; fi; echo key > "$o"; }',
    `gpg() { case "$*" in *--dearmor*) cat;; *) echo "fpr:::::::::${REPO_KEY_FPR}:";; esac; }`]
  const script = ['umask 077', `mkdir -p ${apt}/keyrings ${apt}/sources.list.d`, `printf stale > ${apt}/keyrings/crowdsec.gpg`, `chmod 600 ${apt}/keyrings/crowdsec.gpg`,
    ...head, ...fakes, body, 'echo DONE'].join('\n')
  const r = spawnSync('bash', ['-c', script], { encoding: 'utf8' })
  assert.match(r.stdout, /DONE/, r.stdout + r.stderr)
  assert.equal(statSync(join(apt, 'keyrings/crowdsec.gpg')).mode & 0o777, 0o644)
  assert.equal(statSync(join(apt, 'sources.list.d/crowdsec.list')).mode & 0o777, 0o644)
  assert.equal(readFile(join(apt, 'keyrings/crowdsec.gpg'), 'utf8'), 'key\n', 'the stale keyring was replaced')
  assert.match(readFile(join(apt, 'sources.list.d/crowdsec.list'), 'utf8'), /^deb \[signed-by=\S*\/keyrings\/crowdsec\.gpg\] https:\/\/packagecloud\.io\/crowdsec\/crowdsec\/debian bookworm main$/m)
  assert.ok(!existsSync(`${d}/log`) || !/404/.test(readFile(`${d}/log`, 'utf8')), 'no 404 in the log')
})

test("allow-list script runs under set -u (it used to write to an unset $LOG and stop)", () => {
  assert.doesNotMatch(allowlistScript('203.0.113.5'), /\$LOG/)
})

test("inspection: the commonest client addresses in nginx's access logs, read by the real script", () => {
  const d = mkdtempSync(join(tmpdir(), 'hpx-cs-'))
  const log = join(d, 'site.log')
  const row = (ip: string) => `${ip} - - [18/Dec/2026:01:00:00 +0000] "GET / HTTP/1.1" 200 12 "-" "x"`
  writeFileSync(log, [...Array(7).fill(row('10.20.0.30')), ...Array(2).fill(row('203.0.113.9')), row('127.0.0.1'), 'garbage line'].join('\n') + '\n')
  const fake = `nginx() { echo "  access_log ${log} combined;"; }`
  const r = spawnSync('bash', ['-c', `${fake}\n${inspectScript()}`], { encoding: 'utf8' })
  const seen = parseInspect(r.stdout)
  assert.deepEqual(seen.peers[0], { ip: '10.20.0.30', count: 7 }, r.stdout)
  assert.ok(seen.peers.some(p => p.ip === '203.0.113.9'))
  assert.deepEqual(parseInspect('CSX1 peer 5 10.20.0.30\nCSX1 peer 9 $(reboot)\nCSX1 peer 1 999.1.1.1\nCSX1 end').peers, [{ ip: '10.20.0.30', count: 5 }])
})

test("proxy from the access log: the busiest private peer, never loopback, the container itself or a public address", () => {
  assert.deepEqual(proxyFromPeers({ ip: '10.20.0.38', peers: [{ ip: '127.0.0.1', count: 90 }, { ip: '10.20.0.38', count: 50 }, { ip: '10.20.0.30', count: 40 }] }), { address: '10.20.0.30', source: 'access-log', detail: "nginx's access log: most requests come from 10.20.0.30" })
  assert.equal(proxyFromPeers({ ip: '10.20.0.38', peers: [{ ip: '203.0.113.9', count: 90 }, { ip: '10.20.0.30', count: 3 }] }), null, 'visitors arrive directly: nothing is guessed')
  assert.equal(proxyFromPeers({ ip: null, peers: [] }), null)
})

const LIST: ProxyListEntry[] = [
  { domains: ['*.example.com'], forwardHost: '10.20.0.99', proxyAddress: '10.20.0.31', proxyName: 'Wildcard NPM' },
  { domains: ['other.example.net'], forwardHost: '10.20.0.38', proxyAddress: '10.20.0.32', proxyName: 'Other NPM' },
  { domains: ['www.example.com', 'example.com'], forwardHost: '10.20.0.38', proxyAddress: '10.20.0.30', proxyName: 'Nginx Proxy Manager' },
  { domains: ['example.com'], forwardHost: '10.20.0.38', proxyAddress: null, proxyName: 'Unknown address' },
  { domains: ['example.com'], forwardHost: '10.20.0.38', proxyAddress: '203.0.113.4', proxyName: 'Public' },
]

test("proxy from HyperProx's proxy list: the host serving the site's domain, and that proxy's LAN address", async () => {
  assert.deepEqual(siteNames({ domain: 'Example.com.', url: 'https://www.example.com/wp-admin' }), ['example.com', 'www.example.com'])
  assert.deepEqual(siteNames({ url: 'http://10.20.0.38/' }), [])
  assert.deepEqual(proxyFromList({ domain: 'example.com', ip: '10.20.0.38' }, LIST), { address: '10.20.0.30', source: 'proxy-list', detail: 'Nginx Proxy Manager serves example.com' })
  assert.equal(proxyFromList({ url: 'https://blog.example.com/' }, LIST)!.address, '10.20.0.31', 'a wildcard host counts')
  assert.equal(proxyFromList({ domain: 'deep.blog.example.com' }, LIST), null, 'a wildcard covers one label only')
  assert.equal(proxyFromList({ domain: 'nowhere.example.org' }, LIST), null)
  assert.equal(proxyFromList({}, LIST), null)
  assert.equal(await proxyAddressOf('http://10.20.0.30:81'), '10.20.0.30')
  assert.equal(await proxyAddressOf('http://npm.example.lan:81', async () => ['203.0.113.4', '10.20.0.30']), '10.20.0.30')
  assert.equal(await proxyAddressOf('http://127.0.0.1:81'), null); assert.equal(await proxyAddressOf('http://203.0.113.4:81'), null)
  assert.equal(await proxyAddressOf('http://npm.example.lan:81', async () => { throw new Error('no such name') }), null); assert.equal(await proxyAddressOf('not a url'), null)
})

test("plan: a typed proxy wins, then the one HyperProx found, then the access log; with none it asks, without an error", () => {
  const bare = { ...good, realIpFrom: [], realIpHeader: false, ip: '10.20.0.38' }
  const found = { address: '10.20.0.30', source: 'proxy-list' as const, detail: 'x' }
  const typed = planInstall(bare, { hyperproxAddress: '10.20.0.51', proxyAddress: '10.20.0.33', detectedProxy: found })
  assert.equal(typed.addRealIp, '10.20.0.33'); assert.equal(typed.proxySource, 'given')
  const listed = planInstall({ ...bare, peers: [{ ip: '10.20.0.34', count: 9 }] }, { hyperproxAddress: '10.20.0.51', detectedProxy: found })
  assert.equal(listed.addRealIp, '10.20.0.30'); assert.equal(listed.proxySource, 'proxy-list')
  const logged = planInstall({ ...bare, peers: [{ ip: '10.20.0.34', count: 9 }] }, { hyperproxAddress: '10.20.0.51' })
  assert.equal(logged.addRealIp, '10.20.0.34'); assert.equal(logged.proxySource, 'access-log'); assert.equal(logged.refusal, undefined)
  const none = planInstall(bare, { hyperproxAddress: '10.20.0.51' })
  assert.equal(none.needsProxy, true); assert.match(none.refusal!, /could not find that proxy\. Type the proxy's address/)
  assert.equal(planInstall(good, { hyperproxAddress: '10.20.0.51', detectedProxy: found }).addRealIp, null, 'nginx that already trusts its proxy is left alone')
})

const INSPECT_BARE = ['CSX1 os debian 13', 'CSX1 mem 2048', 'CSX1 nginx yes', 'CSX1 nginxconfig ok', 'CSX1 crowdsec no', 'CSX1 apt yes', 'CSX1 ip 10.20.0.38']
test("routes: /install/proxy fills the field from the proxy list without entering the container, then from the access log, else asks quietly", async () => {
  const P = '/api/plugins/crowdsec/install'
  const site = { id: 's1', name: 'Example', vmid: 138, node: 'node-a', domain: 'example.com' } as any
  const listed = await app('admin', { sites: async () => [site], proxyList: async () => LIST })
  const r1 = await listed.f.inject({ method: 'POST', url: `${P}/proxy`, payload: { site: 's1' } })
  assert.equal(r1.statusCode, 200); assert.deepEqual(r1.json().data, { address: '10.20.0.30', source: 'proxy-list', detail: 'Nginx Proxy Manager serves example.com', needed: true }); assert.deepEqual(listed.ran, [])
  const logOnly = await app('admin', { sites: async () => [site], proxyList: async () => { throw new Error('NPM is down') }, run: async () => ({ code: 0, output: [...INSPECT_BARE, 'CSX1 peer 40 10.20.0.30', 'CSX1 end'].join('\n') }) })
  assert.deepEqual((await logOnly.f.inject({ method: 'POST', url: `${P}/proxy`, payload: { site: 's1' } })).json().data, { address: '10.20.0.30', source: 'access-log', detail: "nginx's access log: most requests come from 10.20.0.30", needed: true })
  const nothing = await app('admin', { sites: async () => [site], proxyList: async () => [], run: async () => ({ code: 0, output: [...INSPECT_BARE, 'CSX1 end'].join('\n') }) })
  const r3 = await nothing.f.inject({ method: 'POST', url: `${P}/proxy`, payload: { site: 's1' } })
  assert.equal(r3.statusCode, 200); assert.deepEqual(r3.json().data, { address: null, source: null, detail: null, needed: true })
  const down = await app('admin', { sites: async () => [site], proxyList: async () => [], run: async () => { throw new Error('ssh timed out') } })
  const r4 = await down.f.inject({ method: 'POST', url: `${P}/proxy`, payload: { site: 's1' } })
  assert.equal(r4.statusCode, 200, 'a container it cannot look inside is "not found", not an error'); assert.equal(r4.json().data.address, null)
  const trusted = await app('admin', { sites: async () => [site], proxyList: async () => [] })
  assert.equal((await trusted.f.inject({ method: 'POST', url: `${P}/proxy`, payload: { site: 's1' } })).json().data.needed, false)
  assert.equal((await trusted.f.inject({ method: 'POST', url: `${P}/proxy`, payload: { site: 'nope' } })).statusCode, 404)
  assert.equal((await (await app('operator')).f.inject({ method: 'POST', url: `${P}/proxy`, payload: { site: 's1' } })).statusCode, 403)
  assert.equal(requiredRole('POST', `${P}/proxy`), 'admin'); assert.equal(tokenForbidden('POST', `${P}/proxy`), true); assert.equal(needsConfirm('POST', `${P}/proxy`), false)
})

test("routes: preview uses the proxy HyperProx found and says where from; with none it asks (needsProxy), no plan", async () => {
  const P = '/api/plugins/crowdsec/install'
  const site = { id: 's1', name: 'Example', vmid: 138, node: 'node-a', domain: 'example.com' } as any
  const bare = async () => ({ code: 0, output: [...INSPECT_BARE, 'CSX1 end'].join('\n') })
  const a = await app('admin', { sites: async () => [site], proxyList: async () => LIST, run: bare })
  const pv = (await a.f.inject({ method: 'POST', url: `${P}/preview`, payload: { site: 's1' } })).json().data
  assert.ok(pv.planId); assert.equal(pv.proxyAddress, '10.20.0.30'); assert.equal(pv.proxySource, 'proxy-list'); assert.equal(pv.needsProxy, false)
  assert.ok(pv.steps.some((t: string) => t.includes('trust 10.20.0.30')))
  const b = await app('admin', { sites: async () => [site], proxyList: async () => [], run: bare })
  const none = (await b.f.inject({ method: 'POST', url: `${P}/preview`, payload: { site: 's1' } })).json().data
  assert.equal(none.planId, null); assert.equal(none.needsProxy, true)
  const typed = (await b.f.inject({ method: 'POST', url: `${P}/preview`, payload: { site: 's1', proxyAddress: '10.20.0.33' } })).json().data
  assert.equal(typed.proxyAddress, '10.20.0.33'); assert.equal(typed.proxySource, 'given')
})
