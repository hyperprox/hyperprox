// CrowdSec "Protect your network": allow-list, router sync, rollback, turn off, re-run idempotence, routes.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import Fastify from 'fastify'
import {
  buildAllowList, isAllowed, lanRangesOf, normalizeRange, routerSyncPlan, routerTimeout, bansFromAlerts, routerEnablePlan, routerConfirmPlan, routerOffPlan,
  proxyNftRules, proxyInstallScript, centralScript, parseSelfTest, parseLook, lookScript, proxyRemoveScript, websiteJoinScript, centralEnrolScript,
  BLOCK_LIST, ROUTER_COMMENT, REVERT_SCHEDULER, PROXY_BOUNCER, PRIVATE_RANGES, orderAddresses, centralBindScript, bouncerPulledScript, parsePulled, TAILSCALE_RANGE,
} from '../src/lib/crowdsec/network'
import { apt, dnf } from '../src/lib/crowdsec/pkg'
import { admitted, installScript, planInstall, reconnectScript, type Inspection } from '../src/lib/crowdsec/install'
import { NetworkService, emptyState, type NetworkDeps, type NetworkState } from '../src/lib/crowdsec/network-service'
import { guestFromInstalls } from '../src/lib/crowdsec/client'
import { buildCrowdsecRoutes } from '../src/routes/crowdsec'
import { requiredRole, needsConfirm } from '../src/lib/roles'
import { tokenForbidden } from '../src/lib/api-tokens'
import { describeAction } from '../src/lib/confirm-text'
import { crowdsecPlugin } from '../src/plugins/crowdsec'
import { spawnSync } from 'node:child_process'

// ── allow-list ───────────────────────────────────────────────────────────────

test('allow-list: requester, LAN ranges of the cluster, HyperProx, loopback, ticked; bad ticks refused in words', () => {
  const a = buildAllowList({ requester: '::ffff:198.51.100.7', clusterAddresses: ['10.20.0.11', '10.20.0.12'], hyperprox: '10.20.0.20', ticked: ['203.0.113.0/24', '203.0.113.9', 'nonsense', '0.0.0.0/0'] })
  assert.deepEqual(a.entries.map(e => [e.address, e.why]), [['198.51.100.7', 'you'], ['10.0.0.0/8', 'lan'], ['10.20.0.20', 'hyperprox'], ['127.0.0.1', 'loopback'], ['203.0.113.0/24', 'ticked'], ['203.0.113.9', 'ticked']])
  assert.equal(a.problems.length, 2)
  assert.ok(isAllowed('10.1.2.3', a.entries)); assert.ok(isAllowed('203.0.113.77', a.entries)); assert.ok(isAllowed('198.51.100.7', a.entries))
  assert.ok(!isAllowed('198.51.100.8', a.entries))
  const none = buildAllowList({ requester: '2001:db8::1', clusterAddresses: [], hyperprox: null })
  assert.match(none.problems[0], /could not read your own address/)
  assert.deepEqual(lanRangesOf([]), [...PRIVATE_RANGES]); assert.equal(PRIVATE_RANGES.length, 3); assert.equal(PRIVATE_RANGES[0], '10.0.0.0/8')
  assert.equal(normalizeRange('10.20.0.77/24'), '10.20.0.0/24'); assert.equal(normalizeRange('10.20.0.77/32'), '10.20.0.77'); assert.equal(normalizeRange('1.2.3.4/4'), null)
})

test('the proxy firewall: allow-list accepted before the drop, drop on 80 and 443 only, in prerouting', () => {
  const r = proxyNftRules([{ address: '10.0.0.0/8', why: 'lan' }, { address: '198.51.100.7', why: 'you' }])
  const accept = r.indexOf('ip saddr @hyperprox-allow accept'), drop = r.indexOf('tcp dport { 80, 443 } ip saddr @crowdsec-blacklists drop')
  assert.ok(accept > 0 && drop > accept)
  assert.match(r, /elements = \{ 10\.0\.0\.0\/8, 198\.51\.100\.7 \}/)
  assert.match(r, /hook prerouting/)
  assert.doesNotMatch(r, /dport \{ [^}]*22/)
  assert.throws(() => proxyNftRules(['10.0.0.1; drop']), /Refused/)
})

// ── router ───────────────────────────────────────────────────────────────────

test('router sync: adds bans with their time left, removes ours that are gone, never LAN/admin, leaves others alone', () => {
  const allow = buildAllowList({ requester: '198.51.100.7', clusterAddresses: ['10.20.0.11'], hyperprox: '10.20.0.20' }).entries
  const bans = [
    { ip: '203.0.113.9', remainingSec: 3600, origin: 'crowdsec' }, { ip: '203.0.113.10', remainingSec: 90061, origin: 'cscli' },
    { ip: '10.20.0.50', remainingSec: 3600, origin: 'crowdsec' }, { ip: '198.51.100.7', remainingSec: 3600, origin: 'crowdsec' }, { ip: '203.0.113.11', remainingSec: 10, origin: 'crowdsec' },
  ]
  const existing = [
    { id: '*1', address: '203.0.113.9', list: BLOCK_LIST, comment: ROUTER_COMMENT }, { id: '*2', address: '203.0.113.99', list: BLOCK_LIST, comment: ROUTER_COMMENT },
    { id: '*3', address: '203.0.113.98', list: BLOCK_LIST, comment: 'by hand' }, { id: '*4', address: '198.51.100.7', list: BLOCK_LIST, comment: ROUTER_COMMENT },
  ]
  const p = routerSyncPlan(bans, existing, allow)
  assert.deepEqual(p.add, [{ address: '203.0.113.10', timeout: '1d1h1m1s' }])
  assert.deepEqual(p.remove.map(r => r.id).sort(), ['*2', '*4'])
  assert.equal(p.filtered, 3)
  assert.equal(routerTimeout(30), '1m')
  // capped: busiest-time-left first
  const many = Array.from({ length: 5 }, (_, i) => ({ ip: `203.0.113.${20 + i}`, remainingSec: 1000 + i * 100, origin: 'crowdsec' }))
  const c = routerSyncPlan(many, [], [], 3)
  assert.equal(c.capped, 2); assert.deepEqual(c.add.map(a => a.address), ['203.0.113.24', '203.0.113.23', '203.0.113.22'])
})

test('bans from alerts: ip bans only, longest remaining kept', () => {
  const b = bansFromAlerts([{ decisions: [{ type: 'ban', scope: 'Ip', value: '203.0.113.9', duration: '3h59m0s', origin: 'crowdsec' }, { type: 'captcha', scope: 'Ip', value: '203.0.113.8', duration: '1h' }, { type: 'ban', scope: 'Range', value: '203.0.113.0/24', duration: '1h' }] },
    { decisions: [{ type: 'ban', scope: 'ip', value: '203.0.113.9', duration: '9h', origin: 'cscli' }, { type: 'ban', scope: 'ip', value: '203.0.113.7', duration: '-5s' }] }])
  assert.deepEqual(b, [{ ip: '203.0.113.9', remainingSec: 32400, origin: 'cscli' }])
})

test('router plans: raw prerouting drop on the WAN with the router\'s own 2-minute undo; keep removes the undo; off removes both', () => {
  const p = routerEnablePlan(['ether1'])
  const rule = p.steps[0].forward as any
  assert.equal(rule.path, '/ip/firewall/raw'); assert.equal(rule.props.chain, 'prerouting'); assert.equal(rule.props['src-address-list'], BLOCK_LIST); assert.equal(rule.props['in-interface'], 'ether1')
  const sched = p.steps[1].forward as any
  assert.equal(sched.path, '/system/scheduler'); assert.equal(sched.props.interval, '2m'); assert.match(sched.props['on-event'], /raw remove/); assert.match(sched.props['on-event'], /address-list remove/)
  assert.deepEqual(p.steps[0].inverse[0], { kind: 'remove', path: '/ip/firewall/raw', where: { comment: ROUTER_COMMENT, 'in-interface': 'ether1' } })
  assert.deepEqual(routerConfirmPlan().steps[0].forward, { kind: 'remove', path: '/system/scheduler', where: { name: REVERT_SCHEDULER } })
  assert.equal(routerOffPlan(['ether1']).steps.length, 2)
  assert.throws(() => routerEnablePlan(['bad;iface']), /internet/)
})

// ── scripts ──────────────────────────────────────────────────────────────────

test('scripts parse as shell, quote secrets, and go through the package-manager abstraction', () => {
  const allow = [{ address: '10.0.0.0/8', why: 'lan' as const }]
  const scripts = [
    lookScript(),
    centralScript({ lanRanges: ['10.0.0.0/8'], allow, pm: apt }),
    proxyInstallScript({ central: '10.20.0.45', machine: 'hyperprox-proxy', password: 'p'.repeat(32), bouncerKey: 'k'.repeat(32), logs: { kind: 'npm', dir: '/opt/npm/data/logs' }, allow, pm: apt }),
    proxyRemoveScript({ pm: apt, stopAgent: true }),
    websiteJoinScript({ central: '10.20.0.45', machine: 'hyperprox-site-210', password: 'p'.repeat(32), bouncerKey: 'k'.repeat(32) }),
    centralEnrolScript({ machine: 'hyperprox-proxy', password: 'p'.repeat(32), bouncer: { name: PROXY_BOUNCER, key: 'k'.repeat(32) } }),
  ]
  for (const s of scripts) assert.equal(spawnSync('bash', ['-n'], { input: s }).status, 0, s.slice(0, 80))
  assert.match(scripts[2], /crowdsecurity\/nginx-proxy-manager/); assert.match(scripts[2], /set-only: true/); assert.match(scripts[2], /apt-get install -y -qq crowdsec-firewall-bouncer-nftables/)
  assert.throws(() => centralEnrolScript({ machine: 'x; rm', password: 'p'.repeat(32) }), /Refused/)
  assert.throws(() => proxyInstallScript({ central: '10.20.0.45', machine: 'hyperprox-proxy', password: "p'$(id)".padEnd(20, 'x'), bouncerKey: 'k'.repeat(32), logs: { kind: 'nginx' }, allow, pm: apt }), /Refused/)
  assert.equal(dnf.supported, false); assert.match(dnf.install(['crowdsec'], 'x')[0], /^fail/)
  assert.throws(() => apt.install(['crowdsec; rm -rf /'], 'x'), /Refused/)
})

test('self-test parsing: every check must pass', () => {
  const good = 'CSX1 bouncer yes\nCSX1 table yes\nCSX1 adminbanned no\nCSX1 adminallowed yes\nCSX1 site www.example.net 200\nCSX1 end\n'
  assert.equal(parseSelfTest(good, '198.51.100.7').ok, true)
  assert.equal(parseSelfTest(good.replace('www.example.net 200', 'www.example.net 000'), '198.51.100.7').ok, false)
  assert.equal(parseSelfTest(good.replace('adminbanned no', 'adminbanned yes'), '198.51.100.7').ok, false)
  assert.equal(parseSelfTest('CSX1 bouncer yes\n', null).ok, false)
  assert.deepEqual(parseLook('CSX1 os debian 13\nCSX1 pm apt\nCSX1 npmlogs /opt/npm/data/logs\nCSX1 end\n').npmLogs, '/opt/npm/data/logs')
})

// ── the service, against stand-ins ───────────────────────────────────────────

interface Fake { probes: string[]; deps: NetworkDeps; state: () => NetworkState; scripts: Array<[string, string]>; audits: string[]; router: { rows: any[]; puts: any[]; deletes: string[]; raw: any[]; sched: any[] }; plans: string[]; created: number; saved: any[] }
function fake(o: { selfTest?: string; proxy?: boolean; router?: boolean; central?: boolean; reach?: string[]; pulled?: boolean; tailscale?: boolean } = {}): Fake {
  let state: NetworkState = emptyState()
  const scripts: Array<[string, string]> = [], audits: string[] = [], plans: string[] = [], saved: any[] = [], probes: string[] = []
  const router = { rows: [] as any[], puts: [] as any[], deletes: [] as string[], raw: [] as any[], sched: [] as any[] }
  const f: Fake = { state: () => state, scripts, audits, router, plans, created: 0, saved, probes, deps: null as any }
  let n = 0
  f.deps = {
    store: { read: async () => JSON.parse(JSON.stringify(state)), write: async s => { state = JSON.parse(JSON.stringify(s)) } },
    async run(g, script) {
      const who = `${g.node}:${g.vmid}`; scripts.push([who, script])
      if (script.includes('CSX1 npmlogs')) return { code: 0, output: `CSX1 os debian 13\nCSX1 pm apt\n${g.vmid === 101 ? 'CSX1 npmlogs /opt/npm/data/logs\n' : ''}${g.vmid === 145 || g.vmid === 146 ? `CSX1 addr 100.101.1.5\nCSX1 addr 10.20.0.${g.vmid - 100}\n` : ''}CSX1 end\n` }
      if (script.includes('CSX1 bound')) return { code: 0, output: 'CSX1 bound\nCSX1 ok\n' }
      if (script.includes('CSX1 lastpull')) return { code: 0, output: o.pulled === false ? 'CSX1 lastpull none\n' : 'CSX1 lastpull 2026-12-18T10:00:05Z\n' }
      if (script.includes('CSX1 os ') && script.includes('CSX1 nginx')) return { code: 0, output: g.vmid === 210 ? 'CSX1 os debian 13\nCSX1 mem 2048\nCSX1 nginx yes\nCSX1 crowdsec yes\nCSX1 ours yes\nCSX1 apt yes\nCSX1 ip 10.20.0.70\nCSX1 end\n' : 'CSX1 os debian 13\nCSX1 nginx yes\nCSX1 crowdsec no\nCSX1 end\n' }
      if (script.includes('echo "CSX1 reuse"')) return { code: 0, output: `${scripts.filter(s => s[1].includes('echo "CSX1 reuse"')).length > 1 ? 'CSX1 reuse\n' : ''}CSX1 login hyperprox\nCSX1 password ${'s'.repeat(40)}\nCSX1 ok\n` }
      if (script.includes('adminbanned')) return { code: 0, output: o.selfTest ?? 'CSX1 bouncer yes\nCSX1 table yes\nCSX1 adminbanned no\nCSX1 adminallowed yes\nCSX1 site www.example.net 200\nCSX1 end\n' }
      if (script.includes('CSX1 removed')) return { code: 0, output: 'CSX1 removed\n' }
      if (script.includes('CSX1 cleaned')) return { code: 0, output: 'CSX1 cleaned\n' }
      return { code: 0, output: 'CSX1 ok\n' }
    },
    findCentral: async () => o.central ? { node: 'pve-a', vmid: 145, ip: '10.20.0.45' } : null,
    createCentral: async p => { f.created++; return { node: p.node ?? 'pve-a', vmid: 146, ip: p.ip.split('/')[0] } },
    sites: async () => [{ id: 'blog', name: 'Blog', node: 'pve-b', vmid: 210 }, { id: 'wiki', name: 'Wiki', node: 'pve-b', vmid: 211 }],
    proxy: async () => o.proxy === false ? null : { node: 'pve-a', vmid: 101, ip: '10.20.0.31', name: 'Edge proxy', hosts: ['www.example.net'] },
    clusterAddresses: async () => ['10.20.0.11', '10.20.0.12'],
    hyperproxAddress: () => '10.20.0.20',
    hasTailscale: () => !!o.tailscale,
    probe: async (url: string) => { probes.push(url); return !o.reach || o.reach.some(a => url.includes(`//${a}:`)) },
    saveLogin: async v => { saved.push(v) },
    prove: async () => {},
    lapi: async () => ({ get: async (p: string) => p.includes('origin=crowdsec') ? [{ decisions: [{ type: 'ban', scope: 'Ip', value: '203.0.113.9', duration: '3h', origin: 'crowdsec' }, { type: 'ban', scope: 'Ip', value: '10.20.0.99', duration: '3h' }] }] : [], post: async () => null, del: async () => null }),
    router: async () => o.router === false ? null : {
      wan: ['ether1'],
      client: { get: async (p: string) => p.includes('/firewall/raw') ? router.raw : p.includes('/system/scheduler') ? router.sched : router.rows, put: async (_p: string, b: any) => { router.puts.push(b); router.rows.push({ '.id': `*${router.rows.length + 10}`, ...b }) }, delete: async (p: string) => { router.deletes.push(p); router.rows = router.rows.filter(r => !p.endsWith(`/${r['.id']}`)) } },
      engine: async () => ({}) as any,
    },
    applyChange: async (_d, plan) => {
      plans.push(plan.kind)
      // what the router would then hold: the rule and its undo timer; keep takes the timer off; off takes both
      if (plan.kind === 'crowdsec.router') { router.raw.push({ '.id': '*r1', comment: ROUTER_COMMENT }); router.sched.push({ '.id': '*s1', name: REVERT_SCHEDULER }) }
      if (plan.kind === 'crowdsec.router.keep') router.sched = []
      if (plan.kind === 'crowdsec.router.off') { router.raw = []; router.sched = [] }
      return { id: `c${++n}`, message: 'ok', steps: [] }
    },
    audit: async a => { audits.push(a) },
    now: () => Date.parse('2026-12-18T10:00:00Z'),
    secret: () => `secret${'x'.repeat(20)}${++n}`,
    wait: async () => {},
  }
  return f
}
const job = () => ({ id: 'j', status: 'running' as const, steps: ['central', 'login', 'websites', 'proxy', 'firewall', 'selftest'].map(key => ({ key, label: key, state: 'waiting' as const, detail: null })), message: null, rolledBack: false, startedAt: '', endedAt: null })
const by = { by: 'admin@example.lan', requester: '198.51.100.7', placement: { ip: '10.20.0.46/24', gateway: '10.20.0.1' } }

test('install: creates the central container, stores the login, joins the protected website, protects the proxy', async () => {
  const f = fake()
  const j = await new NetworkService(f.deps).install(job(), by)
  assert.equal(j.status, 'done', j.message ?? '')
  assert.equal(f.created, 1)
  assert.deepEqual(f.saved[0], { url: 'http://10.20.0.46:8080', machine: 'hyperprox', password: 's'.repeat(40), guest: 'pve-a:146' })
  assert.deepEqual(f.state().websites.map(w => w.siteId), ['blog'])
  assert.equal(f.state().proxy?.bouncer, true)
  assert.ok(f.state().allow.some(a => a.address === '198.51.100.7' && a.why === 'you'))
  assert.ok(f.audits.includes('crowdsec.network.install') && f.audits.includes('crowdsec.network.install.done'))
  // no secret in the audit trail or the job
  assert.doesNotMatch(JSON.stringify(j), /sssssss|secretxx/)
})

test('re-run is idempotent: reuses the central container, does not make a second one, no duplicate websites', async () => {
  const f = fake()
  const svc = new NetworkService(f.deps)
  await svc.install(job(), by)
  const again = await svc.install(job(), { ...by, placement: undefined as any })
  assert.equal(again.status, 'done', again.message ?? '')
  assert.equal(f.created, 1)
  assert.match(again.steps[0].detail ?? '', /Reused/)
  assert.equal(f.state().websites.length, 1)
  assert.equal(f.state().websites[0].machine, 'hyperprox-site-210')
})

test('an existing "crowdsec" container is reused, never re-created; a new one needs a placement', async () => {
  const f = fake({ central: true })
  const j = await new NetworkService(f.deps).install(job(), { ...by, placement: undefined as any })
  assert.equal(j.status, 'done'); assert.equal(f.created, 0); assert.equal(f.state().central?.vmid, 145)
  const g = fake()
  const k = await new NetworkService(g.deps).install(job(), { ...by, placement: undefined as any })
  assert.equal(k.status, 'failed'); assert.match(k.message ?? '', /fixed address/)
})

test('rollback: a failed self-test takes the bouncer and rules off again and says why', async () => {
  const f = fake({ selfTest: 'CSX1 bouncer yes\nCSX1 table yes\nCSX1 adminbanned no\nCSX1 adminallowed yes\nCSX1 site www.example.net 000\nCSX1 end\n' })
  const j = await new NetworkService(f.deps).install(job(), by)
  assert.equal(j.status, 'failed'); assert.equal(j.rolledBack, true)
  assert.match(j.message ?? '', /rolled back.*www\.example\.net does not answer/)
  assert.ok(f.scripts.some(([w, s]) => w === 'pve-a:101' && s.includes('nft delete table ip crowdsec') && s.includes('apt-get purge')))
  assert.ok(f.scripts.some(([w, s]) => w === 'pve-a:146' && s.includes(`cscli bouncers delete ${PROXY_BOUNCER}`)))
  assert.equal(f.state().proxy?.bouncer, false)
  assert.ok(f.audits.includes('crowdsec.network.rollback'))
})

test('router: enable syncs the list first (LAN filtered), applies through the engine, keep within 2 minutes; sync removes gone bans', async () => {
  const f = fake()
  const svc = new NetworkService(f.deps)
  await svc.install(job(), by)
  const r = await svc.routerEnable('admin@example.lan')
  // counted from before the change (when the router's timer starts), less the keep margin
  assert.equal(r.confirmBy, '2026-12-18T10:01:45.000Z')
  assert.deepEqual(f.router.puts.map(p => p.address), ['203.0.113.9'])
  assert.equal(f.router.puts[0].comment, ROUTER_COMMENT); assert.equal(f.router.puts[0].timeout, '3h')
  assert.deepEqual(f.plans, ['crowdsec.router'])
  await svc.routerConfirm('admin@example.lan')
  assert.deepEqual(f.plans, ['crowdsec.router', 'crowdsec.router.keep'])
  assert.equal(f.state().router?.confirmed, true)
  // the ban is gone: the next sync removes our entry
  f.deps.lapi = async () => ({ get: async () => [], post: async () => null, del: async () => null })
  assert.deepEqual(await svc.syncRouter(), { added: 0, removed: 1 })
  assert.equal(f.router.rows.length, 0)
})

test('router: keep after two minutes is refused, and tick follows the router\'s own undo', async () => {
  const f = fake()
  const svc = new NetworkService(f.deps)
  await svc.install(job(), by)
  await svc.routerEnable('admin@example.lan')
  const later = Date.parse('2026-12-18T10:03:00Z')
  f.deps.now = () => later
  await svc.tick()
  assert.equal(f.state().router?.enabled, false)
  await assert.rejects(svc.routerConfirm('admin@example.lan'), /no router change waiting/)
})

test('turn off removes the router entries and rule, the proxy bouncer and rules, and the proxy\'s logins', async () => {
  const f = fake()
  const svc = new NetworkService(f.deps)
  await svc.install(job(), by)
  await svc.routerEnable('admin@example.lan')
  f.router.rows.push({ '.id': '*99', address: '203.0.113.200', list: BLOCK_LIST, comment: 'by hand' })
  const r = await svc.turnOff('admin@example.lan')
  assert.deepEqual(r.problems, [])
  assert.deepEqual(f.router.rows.map(x => x['.id']), ['*99'])
  assert.deepEqual(f.plans, ['crowdsec.router', 'crowdsec.router.off'])
  assert.ok(f.scripts.some(([w, s]) => w === 'pve-a:101' && s.includes('systemctl disable --now crowdsec-firewall-bouncer') && s.includes('systemctl disable --now crowdsec >')))
  assert.equal(f.state().proxy, null); assert.equal(f.state().router, null)
  const st = await svc.status()
  assert.equal(st.installed, true); assert.equal(st.proxy, null); assert.equal(st.router.enabled, false)
})

test('status: where it runs, what is protected, what is blocked', async () => {
  const f = fake()
  const svc = new NetworkService(f.deps)
  await svc.install(job(), by)
  const s = await svc.status()
  assert.deepEqual(s.central, { node: 'pve-a', vmid: 146, ip: '10.20.0.46', address: '10.20.0.46', created: true })
  assert.equal(s.proxy?.protected, true); assert.equal(s.websites[0].name, 'Blog'); assert.equal(s.router.available, true)
  assert.equal(s.blocked?.total, 2)
  assert.doesNotMatch(JSON.stringify(s), /password|secret/i)
})

test('setup without node:id: the guest is derived from the network install', async () => {
  assert.deepEqual(await guestFromInstalls('http://10.20.0.45:8080', async () => ({ central: { node: 'pve-a', vmid: 145, ip: '10.20.0.45' } })), { node: 'pve-a', vmid: 145 })
  assert.equal(await guestFromInstalls('http://10.20.0.99:8080', async () => ({ central: { node: 'pve-a', vmid: 145, ip: '10.20.0.45' } })), null)
  const keys = crowdsecPlugin.manifest.settings.map(s => s.key)
  assert.deepEqual(keys, ['url', 'machine', 'password'])
})

// ── routes ───────────────────────────────────────────────────────────────────

async function app(role: 'operator' | 'admin', svc: NetworkService, token = false) {
  const f = Fastify()
  f.addHook('preHandler', async (req: any) => { req.session = { role, email: `${role}@example.lan` }; if (token) req.apiToken = { id: 't' } })
  await f.register(buildCrowdsecRoutes({ network: svc, connection: async () => null, audit: async () => {} }), { prefix: '/api/plugins/crowdsec' })
  return f
}

test('routes: admin only for changes, operator can read status, tokens refused, registered for roles/confirm/tokens', async () => {
  const P = '/api/plugins/crowdsec/network'
  const f = fake(); const svc = new NetworkService(f.deps)
  const op = await app('operator', svc)
  assert.equal((await op.inject({ method: 'GET', url: `${P}/status` })).statusCode, 200)
  assert.equal((await op.inject({ method: 'POST', url: `${P}/off` })).statusCode, 403)
  const tok = await app('admin', svc, true)
  assert.equal((await tok.inject({ method: 'GET', url: `${P}/status` })).statusCode, 403)
  const ad = await app('admin', svc)
  const bad = await ad.inject({ method: 'POST', url: `${P}/install`, payload: { ip: '10.20.0.46', gateway: '10.20.0.1' } })
  assert.equal(bad.statusCode, 400)
  const need = await ad.inject({ method: 'POST', url: `${P}/install`, payload: {} })
  assert.equal(need.statusCode, 400)
  const ok = await ad.inject({ method: 'POST', url: `${P}/install`, payload: { ip: '10.20.0.46/24', gateway: '10.20.0.1', allow: ['203.0.113.0/24'] } })
  assert.equal(ok.statusCode, 200, ok.body)
  const id = ok.json().data.jobId
  for (let i = 0; i < 50 && svc.job(id)?.status === 'running'; i++) await new Promise(r => setTimeout(r, 5))
  const j = await ad.inject({ method: 'GET', url: `${P}/jobs/${id}` })
  assert.equal(j.json().data.status, 'done')
  const opts = await ad.inject({ method: 'GET', url: `${P}/options` })
  assert.equal(opts.json().data.installed, true)
  assert.equal((await ad.inject({ method: 'POST', url: `${P}/router/keep` })).statusCode, 409)
  for (const [m, p] of [['GET', 'status'], ['GET', 'options'], ['POST', 'preview'], ['POST', 'install'], ['GET', 'jobs/0123456789abcdef'], ['POST', 'router'], ['POST', 'router/keep'], ['POST', 'off']] as const) {
    assert.equal(tokenForbidden(m, `${P}/${p}`), true, p)
    assert.equal(requiredRole(m, `${P}/${p}`), p === 'status' ? 'operator' : 'admin', p)
  }
  for (const p of ['install', 'router', 'router/keep', 'off']) { assert.equal(needsConfirm('POST', `${P}/${p}`), true, p); assert.ok(describeAction('POST', `${P}/${p}`, `${P}/${p}`, {}, {}).length > 10) }
  assert.equal(needsConfirm('POST', `${P}/preview`), false)
})

// ── reaching CrowdSec, binding its Local API, the bouncer's key, Tailscale ─────

test('address order: LAN first, then Tailscale, then others; loopback and link-local never', () => {
  assert.deepEqual(orderAddresses(['100.101.1.5', '203.0.113.4', '10.20.0.46', '127.0.0.1', '169.254.1.1', '10.20.0.47', '10.20.0.46']), ['10.20.0.46', '10.20.0.47', '100.101.1.5', '203.0.113.4'])
})

test('probe fallback: the LAN address does not answer HyperProx, Tailscale does: Tailscale is bound and saved', async () => {
  const f = fake({ reach: ['100.101.1.5'] })
  const j = await new NetworkService(f.deps).install(job(), by)
  assert.equal(j.status, 'done', j.message ?? '')
  assert.deepEqual(f.probes.slice(0, 2), ['http://10.20.0.46:8080/health', 'http://100.101.1.5:8080/health'])
  assert.equal(f.saved[0].url, 'http://100.101.1.5:8080')
  assert.equal(f.state().central?.address, '100.101.1.5')
  assert.match(j.steps[0].detail ?? '', /listens on 100\.101\.1\.5:8080 \(HyperProx could not reach 10\.20\.0\.46\)/)
  assert.ok(f.scripts.some(([, s]) => s.includes('listen_uri: 100.101.1.5:8080') && s.includes('CSX1 bound')))
  assert.ok(f.scripts.some(([w, s]) => w === 'pve-a:101' && s.includes('api_url: http://100.101.1.5:8080/')))
  // the container is on Tailscale, so Tailscale is in the allow-list even though HyperProx's own check said no
  assert.ok(f.state().allow.some(a => a.address === TAILSCALE_RANGE && a.why === 'tailscale'))
})

test('probe none: no address answers, nothing is saved, and the job says so plainly', async () => {
  const f = fake({ reach: [] })
  const j = await new NetworkService(f.deps).install(job(), by)
  assert.equal(j.status, 'failed')
  assert.match(j.message ?? '', /could not reach CrowdSec's Local API on any of the container's addresses \(10\.20\.0\.46, 100\.101\.1\.5\), port 8080/)
  assert.equal(j.steps[0].state, 'failed')
  assert.equal(f.saved.length, 0)
  assert.ok(!f.scripts.some(([w]) => w === 'pve-a:101'))
})

test('bouncer key: registered on the central CrowdSec, written into the config (never the placeholder), and pulling is verified', async () => {
  const f = fake()
  const j = await new NetworkService(f.deps).install(job(), by)
  assert.equal(j.status, 'done')
  const enrol = f.scripts.find(([w, s]) => w === 'pve-a:146' && s.includes(`cscli bouncers add ${PROXY_BOUNCER} --key`))
  assert.ok(enrol)
  const key = /--key '([^']+)'/.exec(enrol![1])![1]
  const install = f.scripts.find(([w, s]) => w === 'pve-a:101' && s.includes('crowdsec-firewall-bouncer.yaml'))![1]
  assert.ok(install.includes(`api_key: ${key}`)); assert.match(install, /<API_KEY>.*fail "bouncer key placeholder"/); assert.match(install, /fail "bouncer key not written"/)
  assert.ok(f.scripts.some(([w, s]) => w === 'pve-a:146' && s.includes('CSX1 lastpull')))
})

test('bouncer never pulls: the firewall part is rolled back and the job fails', async () => {
  const f = fake({ pulled: false })
  const j = await new NetworkService(f.deps).install(job(), by)
  assert.equal(j.status, 'failed'); assert.equal(j.rolledBack, true)
  assert.match(j.message ?? '', /never pulled/)
  assert.equal(j.steps.find(s => s.key === 'firewall')?.state, 'failed')
  assert.ok(f.scripts.some(([w, s]) => w === 'pve-a:101' && s.includes('nft delete table ip crowdsec') && s.includes('apt-get purge')))
  assert.ok(f.scripts.some(([w, s]) => w === 'pve-a:146' && s.includes(`cscli bouncers delete ${PROXY_BOUNCER}`) && !s.includes('bouncers add')))
  assert.equal(f.state().proxy?.bouncer, false)
  assert.equal(f.scripts.filter(([, s]) => s.includes('CSX1 lastpull')).length, 6)
})

test('pull parsing and the bind script', () => {
  assert.equal(parsePulled('CSX1 lastpull 2026-12-18T10:00:05Z\n'), true)
  assert.equal(parsePulled('CSX1 lastpull none\n'), false)
  assert.equal(parsePulled('CSX1 lastpull 0001-01-01T00:00:00Z\n'), false)
  assert.equal(parsePulled(''), false)
  const b = centralBindScript('10.20.0.46')
  assert.match(b, /listen_uri: 10\.20\.0\.46:8080/); assert.match(b, /ss -ltnH "sport = :8080".*10\.20\.0\.46:8080/)
  assert.throws(() => centralBindScript('10.20.0.46; reboot'), /Refused/)
  // found live: the engine signs in to its own Local API through local_api_credentials.yaml (127.0.0.1 by default), so
  // binding elsewhere without moving that url leaves CrowdSec unable to start; a failed restart puts both files back
  assert.match(b, /sed -i 's\|\^url: \.\*\|url: http:\/\/10\.20\.0\.46:8080\/\|' \/etc\/crowdsec\/local_api_credentials\.yaml/)
  assert.match(b, /undo\(\) \{[^}]*"\$BK\/creds" \/etc\/crowdsec\/local_api_credentials\.yaml/)
  assert.match(b, /cscli lapi status >\/dev\/null 2>&1 \|\| fail/)
  for (const s of [b, bouncerPulledScript(PROXY_BOUNCER)]) assert.equal(spawnSync('bash', ['-n'], { input: s }).status, 0)
  assert.throws(() => bouncerPulledScript('x"; id'), /Refused/)
  // the central install refuses a Local API that listens on loopback only
  assert.match(centralScript({ lanRanges: ['10.0.0.0/8'], allow: [], pm: apt }), /fail "local api listens on loopback only"/)
})

test('Tailscale: in the allow-list and in the Local API rule when present, absent otherwise', () => {
  const on = buildAllowList({ requester: '198.51.100.7', clusterAddresses: ['10.20.0.11'], hyperprox: '10.20.0.20', tailscale: true }).entries
  assert.ok(on.some(e => e.address === TAILSCALE_RANGE && e.why === 'tailscale'))
  const off = buildAllowList({ requester: '198.51.100.7', clusterAddresses: ['10.20.0.11'], hyperprox: '10.20.0.20' }).entries
  assert.ok(!off.some(e => e.why === 'tailscale'))
  assert.ok(buildAllowList({ requester: null, clusterAddresses: ['100.101.1.9'], hyperprox: null }).entries.some(e => e.why === 'tailscale'))
  assert.match(centralScript({ lanRanges: ['10.0.0.0/8'], allow: [], pm: apt, tailscale: true }), /saddr \{ 127\.0\.0\.1, 10\.0\.0\.0\/8, 100\.64\.0\.0\/10 \}/)
  assert.doesNotMatch(centralScript({ lanRanges: ['10.0.0.0/8'], allow: [], pm: apt }), /100\.64\.0\.0\/10/)
})

test('website install: its Local API rule lets in HyperProx\'s Tailscale address too, when HyperProx has one', () => {
  assert.equal(admitted({ hyperproxAddress: '10.20.0.20' }), '127.0.0.1, 10.20.0.20')
  assert.equal(admitted({ hyperproxAddress: '10.20.0.20', tailscaleAddress: '100.101.1.9' }), '127.0.0.1, 10.20.0.20, 100.101.1.9')
  assert.throws(() => admitted({ hyperproxAddress: '10.20.0.20', tailscaleAddress: '10.20.0.21' }), /Tailscale/)
  assert.throws(() => admitted({ hyperproxAddress: '10.20.0.20', tailscaleAddress: '100.101.1.9; nft flush ruleset' }), /Tailscale/)
  const rule = /tcp dport 8080 ip saddr \{ 127\.0\.0\.1, 10\.20\.0\.20, 100\.101\.1\.9 \} accept/
  assert.match(installScript({ addRealIp: null, hyperproxAddress: '10.20.0.20', tailscaleAddress: '100.101.1.9' }), rule)
  assert.match(installScript({ addRealIp: null, hyperproxAddress: '10.20.0.20' }), /saddr \{ 127\.0\.0\.1, 10\.20\.0\.20 \} accept/)
  // Reconnect rewrites a rule that does not yet admit the Tailscale address.
  const rc = reconnectScript({ hyperproxAddress: '10.20.0.20', tailscaleAddress: '100.101.1.9' })
  assert.match(rc, /grep -q 'saddr \{ 127\.0\.0\.1, 10\.20\.0\.20, 100\.101\.1\.9 \}'/); assert.match(rc, rule)
  const seen: Inspection = { os: 'debian', osVersion: '13', memoryMb: 2048, nginx: true, nginxConfigOk: true, realIpFrom: ['10.20.0.31'], realIpHeader: true, crowdsec: false, apt: true, ip: '10.20.0.70', ours: false, peers: [], addresses: ['10.20.0.70'] }
  const plan = planInstall(seen, { hyperproxAddress: '10.20.0.20', tailscaleAddress: '100.101.1.9' })
  assert.equal(plan.tailscaleAddress, '100.101.1.9'); assert.ok(plan.steps.some(t => t.includes('Tailscale address 100.101.1.9')))
  assert.equal(planInstall(seen, { hyperproxAddress: '10.20.0.20', tailscaleAddress: '10.9.9.9' }).tailscaleAddress, null)
  assert.equal(planInstall(seen, { hyperproxAddress: '10.20.0.20' }).tailscaleAddress, null)
})

test('a running install is in status (and options), so the page picks it up again after a reload', async () => {
  const f = fake({ central: true })
  let release!: () => void
  const gate = new Promise<void>(r => { release = r })
  const run = f.deps.run
  f.deps.run = async (g, script, max, t) => { if (script.includes('echo "CSX1 reuse"')) await gate; return run(g, script, max, t) }
  const svc = new NetworkService(f.deps)
  const started = svc.start({ by: 'admin@example.lan', requester: '198.51.100.7' })
  assert.equal(svc.runningJob(), started.id)
  assert.equal((await svc.status()).job, started.id)
  const ad = await app('admin', svc)
  assert.equal((await ad.inject({ method: 'GET', url: '/api/plugins/crowdsec/network/status' })).json().data.job, started.id)
  assert.equal((await ad.inject({ method: 'GET', url: '/api/plugins/crowdsec/network/options' })).json().data.job, started.id)
  release()
  for (let i = 0; i < 100 && svc.job(started.id)?.status === 'running'; i++) await new Promise(r => setTimeout(r, 5))
  assert.equal(svc.job(started.id)?.status, 'done')
  assert.equal(svc.runningJob(), null); assert.equal((await svc.status()).job, null)
})

test('the central allowlist is made exactly the allow-list: entries from an earlier run that are gone are removed', () => {
  const c = centralScript({ lanRanges: ['10.0.0.0/8'], allow: [{ address: '198.51.100.7', why: 'you' }, { address: '10.0.0.0/8', why: 'lan' }], pm: apt })
  assert.match(c, /cscli allowlists add hyperprox-network '198\.51\.100\.7' '10\.0\.0\.0\/8'/)
  assert.match(c, /case " 198\.51\.100\.7 10\.0\.0\.0\/8 " in \*" \$v "\*\) ;; \*\) cscli allowlists remove hyperprox-network "\$v"/)
  assert.equal(spawnSync('bash', ['-n'], { input: c }).status, 0)
  // what the loop does, with cscli stood in: the stale admin address goes, the kept ones stay
  const fakeCscli = 'cscli() { if [ "$2" = inspect ]; then printf \'{"items":[{"value": "198.51.100.7"},{"value": "203.0.113.5"},{"value": "10.0.0.0/8"}]}\'; elif [ "$2" = remove ]; then echo "removed $4" >&3; fi; }; exec 3>&1; LOG=/dev/null; fail() { echo "failed $1"; }'
  const loop = c.split('\n').filter(l => /^for v in|^  case|^done$/.test(l)).join('\n')
  assert.equal(spawnSync('bash', ['-c', `${fakeCscli}\n${loop}`]).stdout.toString().trim(), 'removed 203.0.113.5')
})

test('router: keep is refused when the router already undid the change, even inside the page\'s two minutes', async () => {
  const f = fake()
  const svc = new NetworkService(f.deps)
  await svc.install(job(), by)
  await svc.routerEnable('admin@example.lan')
  // found live on RouterOS: the router's timer ran before the page's deadline; its undo removed the rule and itself
  f.router.raw = []; f.router.sched = []
  await assert.rejects(svc.routerConfirm('admin@example.lan'), (e: any) => e.code === 'too_late')
  assert.equal(f.state().router?.enabled, false); assert.equal(f.state().router?.confirmed, false)
  assert.deepEqual(f.plans, ['crowdsec.router'], 'no keep was sent')
  // kept, then the rule is taken off the router by hand: the next tick says so and stops
  await svc.routerEnable('admin@example.lan'); await svc.routerConfirm('admin@example.lan')
  f.router.raw = []
  await svc.tick()
  assert.equal(f.state().router?.enabled, false); assert.match(f.state().router?.lastError ?? '', /no longer on the router/)
})
