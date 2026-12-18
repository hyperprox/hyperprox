// CrowdSec page: the pure rules (countdowns, ages, where an attacker sits, bar widths, which text is an address) and the
// rendered pieces; the page is registered and carries no secret. Invented names and documentation addresses.
//   cd apps/frontend && node ../api/node_modules/tsx/dist/cli.mjs --tsconfig test/tsconfig.json --test test/crowdsec-page.test.tsx
import "./css-stub"
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { ago, autoProxy, compact, countdown, drain, looksLikeAddress, proxyNote, share, siteNote, hostsText, guardWord, heatOf, heatLevel, forDomain, layerName, realSites, moreNamesText, SITE_WORD, type Domain, type Site } from '../components/plugins/crowdsec/logic'
import { renderToStaticMarkup } from 'react-dom/server'
import { NetworkLead, NetworkPanel } from '../components/plugins/crowdsec/Network'
import { SETUP_LEADS, setupLead } from '../components/plugins/setup-leads'
import { WHY_WORD, blocker, isAllowable, isCidr, jobProgress, keepLeft, mmss, planBody, routerPending, routerRefusal, type NetPlan, type NetStatus } from '../components/plugins/crowdsec/network-logic'

test('ages and countdowns', () => {
  const now = Date.parse('2026-01-10T12:00:00Z')
  assert.equal(ago('2026-01-10T11:59:30Z', now), '30 s ago'); assert.equal(ago('2026-01-10T11:50:00Z', now), '10 min ago'); assert.equal(ago('2026-01-10T07:00:00Z', now), '5 h ago'); assert.equal(ago('nope', now), '--')
  assert.equal(countdown(587, 0, 0), '9m 47s'); assert.equal(countdown(587, 0, 10_000), '9m 37s', 'it runs down by itself between readings')
  assert.equal(countdown(14340, 0, 0), '3h 59m'); assert.equal(countdown(3 * 86400 + 7200, 0, 0), '3d 2h'); assert.equal(countdown(5, 0, 60_000), '0s')
  assert.equal(drain(100, 0, 0, 200), 0.5); assert.equal(drain(100, 0, 200_000, 200), 0); assert.equal(drain(10, 0, 0, 0), 0)
})

test('bars compare, numbers are short', () => {
  assert.equal(share(5, 10), 50); assert.equal(share(1, 1000), 4); assert.equal(share(0, 10), 0)
  assert.equal(compact(null), '--'); assert.equal(compact(1234), '1,234'); assert.equal(compact(15001), '15k'); assert.equal(compact(2_500_000), '2.5M')
})

test('what counts as an address', () => {
  for (const ok of ['203.0.113.7', '2001:db8::1']) assert.equal(looksLikeAddress(ok), true, ok)
  for (const bad of ['', '999.1.1.1', '203.0.113', 'abc', '1.2.3.4; reboot', '203.0.113.7/24']) assert.equal(looksLikeAddress(bad), false, bad)
})

test('the page is registered, asks the server for every change and holds no secret', () => {
  const page = readFileSync(new URL('../components/plugins/crowdsec/CrowdsecPage.tsx', import.meta.url), 'utf8')
  assert.doesNotMatch(page, /password\s*[:=]\s*['"`]|Bearer|machine_id/)
  assert.match(readFileSync(new URL('../app/plugins/[id]/page.tsx', import.meta.url), 'utf8'), /params\.id === 'crowdsec'\) return <CrowdsecPage/)
  assert.match(page, /\/api\/plugins\/crowdsec/)
})

test('site words: quiet says no attacks seen, never offline', () => {
  const site = (o: Partial<Site>): Site => ({ machine: 'm1', short: 'm1', name: 'Site A', named: true, guest: null, method: null, local: false, status: 'quiet', lastSeen: null, attacks24h: 0, bans: 0, wouldBan: 0, scenarios: [], hosts: [], hostsMore: 0, labelHosts: [], seenAtProxy: null, ...o })
  assert.match(siteNote(site({ status: 'quiet', method: 'nginx bouncer' })), /No attacks seen in 7 days/)
  assert.doesNotMatch(siteNote(site({})) + SITE_WORD.quiet, /offline|down/i)
  assert.match(siteNote(site({ status: 'watching' })), /no blocking method is set/); assert.match(siteNote(site({ status: 'protected', method: 'Apache blocklist' })), /Blocking with Apache blocklist/)
  assert.equal(layerName(site({ named: false, name: 'f7d5a895…' })), 'Unnamed machine', 'a machine id is never a name'); assert.equal(layerName(site({})), 'Site A'); assert.equal(layerName(undefined), 'Unknown machine')
  assert.equal(hostsText(['a.example.net', 'b.example.net']), 'a.example.net, b.example.net')
})

test('tiles: guard words, heat, and the feed narrows to one website across its layers', () => {
  assert.equal(guardWord('nginx bouncer'), 'nginx'); assert.equal(guardWord('Apache blocklist'), 'Apache'); assert.equal(guardWord(null), 'agent'); assert.equal(guardWord('  '), 'agent')
  assert.equal(guardWord('a very long custom blocking method'), 'a very long custo…')
  assert.equal(heatOf(0, 10), 0); assert.equal(heatOf(10, 10), 1); assert.ok(heatOf(1, 100) > 0.05 && heatOf(1, 100) < heatOf(25, 100)); assert.equal(heatOf(5, 0), 0)
  assert.deepEqual([0, 0.2, 0.5, 0.9].map(heatLevel), ['none', 'low', 'mid', 'high'])
  const d: Domain = { id: 'blog.example.net', domain: 'blog.example.net', named: true, attacks24h: 3, bans: 1, top: null, lastAttack: null, countries: [], layers: [{ kind: 'proxy', machine: 'p', host: 'blog.example.net', attacks24h: 3, bans: 1 }, { kind: 'own', machine: 'b', host: '', attacks24h: 1, bans: 0 }] }
  const rows = [{ machine: 'p', host: 'blog.example.net', n: 1 }, { machine: 'p', host: 'www.example.net', n: 2 }, { machine: 'b', host: '', n: 3 }, { machine: 'b', host: 'x.example.net', n: 4 }]
  assert.deepEqual(forDomain(rows, d).map(r => r.n), [1, 3], "a layer's own bucket only: the proxy's other websites and the agent's other hosts stay out"); assert.equal(forDomain(rows, null).length, 4)
})

test('the protection picture: one tile per website, quiet ones folded, details in a drawer, no id on the face', () => {
  const dir = '../components/plugins/crowdsec/'
  const cards = readFileSync(new URL(dir + 'SiteCards.tsx', import.meta.url), 'utf8'), drawer = readFileSync(new URL(dir + 'SiteDrawer.tsx', import.meta.url), 'utf8'), form = readFileSync(new URL(dir + 'NameForm.tsx', import.meta.url), 'utf8')
  assert.match(cards, /quiet site/); assert.match(cards, /aria-haspopup="dialog"/); assert.doesNotMatch(cards, /\.guest|\.short|\.machine\}/, 'no machine id or container on a tile')
  assert.match(drawer, /role="dialog"/); assert.match(drawer, /Technical details/); assert.match(drawer, /<summary>Details<\/summary>/); assert.match(drawer, /Show attacks/); assert.match(drawer, /Name this site/)
  assert.match(form, /\/api\/plugins\/crowdsec/); assert.match(form, /hosts: hosts\.trim\(\)/)
})

test('protect a website: the proxy field fills itself in, says where from, and asks quietly only when nothing was found', () => {
  assert.equal(proxyNote(null), null, 'nothing is said before the look has answered')
  assert.match(proxyNote({ address: '10.20.0.30', source: 'proxy-list', detail: 'Nginx Proxy Manager serves example.com', needed: true })!, /^Found in your proxy list: Nginx Proxy Manager serves example\.com\.$/)
  assert.match(proxyNote({ address: '10.20.0.30', source: 'access-log', detail: null, needed: true })!, /access log: 10\.20\.0\.30/)
  assert.match(proxyNote({ address: null, source: null, detail: null, needed: true })!, /could not find a proxy .* type its address/)
  assert.match(proxyNote({ address: null, source: null, detail: null, needed: false })!, /already knows/)
  const f = { address: '10.20.0.30', source: 'proxy-list' as const, detail: null, needed: true }
  assert.equal(autoProxy('', false, f), '10.20.0.30'); assert.equal(autoProxy('10.20.0.33', true, f), '10.20.0.33', 'never over what the person typed')
  assert.equal(autoProxy('', false, { ...f, address: null }), '')
  const page = readFileSync(new URL('../components/plugins/crowdsec/CrowdsecPage.tsx', import.meta.url), 'utf8')
  assert.match(page, /\$\{API\}\/install\/proxy/)
  assert.match(page, /<Notice kind=\{plan\.needsProxy \? 'info' : 'error'\}>/, 'a missing proxy is a question, not a red error')
  assert.doesNotMatch(page, /only if asked/)
})

test('an own agent\'s alerts with no website count toward its site in the feed', () => {
  const d: Domain = { id: 'blog.example.net', domain: 'blog.example.net', named: true, attacks24h: 15, bans: 0, top: null, lastAttack: null, countries: [], layers: [{ kind: 'own', machine: 'b', host: 'blog.example.net', hosts: ['blog.example.net', ''], attacks24h: 15, bans: 0 }] }
  const rows = [{ machine: 'b', host: 'blog.example.net', n: 1 }, { machine: 'b', host: '', n: 2 }, { machine: 'p', host: '', n: 3 }]
  assert.deepEqual(forDomain(rows, d).map(r => r.n), [1, 2])
})

test('sites protected leaves out "unknown host" and "Unnamed site"; names past the limit get a line', () => {
  const dom = (id: string, domain: string, named: boolean): Domain => ({ id, domain, named, attacks24h: 1, bans: 0, top: null, lastAttack: null, countries: [], layers: [{ kind: 'proxy', machine: 'p', host: '', attacks24h: 1, bans: 0 }] })
  const ds = [dom('a.example.net', 'a.example.net', true), dom('u:p', 'unknown host', false), dom('u:q', 'unknown host', false), dom('m:x', 'Unnamed site', false), dom('m:y', 'Quiet site', true)]
  assert.deepEqual(realSites(ds).map(d => d.domain), ['a.example.net', 'Quiet site'])
  const summary = readFileSync(new URL('../components/plugins/crowdsec/Summary.tsx', import.meta.url), 'utf8')
  assert.match(summary, /realSites\(o\.domains\)/); assert.match(summary, /compact\(real\.length\)/); assert.doesNotMatch(summary, /compact\(o\.domains\.length\)/)
  assert.equal(moreNamesText(0), null); assert.equal(moreNamesText(undefined), null)
  assert.equal(moreNamesText(1), '+1 more website name not listed here'); assert.equal(moreNamesText(1234), '+1,234 more website names not listed here')
  const cards = readFileSync(new URL('../components/plugins/crowdsec/SiteCards.tsx', import.meta.url), 'utf8')
  assert.match(cards, /moreNamesText\(o\.domainsMore\)/); assert.match(cards, /key=\{d\.id\}/, 'tiles are keyed by id: two unknown hosts never collide')
})

// ---- Protect your network -----------------------------------------------------------------------------------------
const NET: NetStatus = {
  installed: true,
  central: { node: 'pve-a', vmid: 145, ip: '10.20.0.45', address: '10.20.0.45', created: true },
  websites: [{ name: 'Blog', node: 'pve-b', vmid: 210, machine: 'hyperprox-site-210' }],
  proxy: { name: 'Edge proxy', node: 'pve-a', vmid: 101, ip: '10.20.0.31', logs: 'npm', protected: true, selfTest: { at: '2026-01-10T11:00:00Z', ok: true, checks: [{ name: 'site:www.example.net', ok: true, detail: 'www.example.net answers through the proxy (HTTP 200).' }] } },
  router: { available: true, enabled: false, confirmed: false, confirmBy: null, entries: 0, lastSync: null, lastError: null },
  allow: [{ address: '198.51.100.200', why: 'you' }, { address: '10.0.0.0/8', why: 'lan' }, { address: '100.64.0.0/10', why: 'tailscale' }, { address: '10.20.0.20', why: 'hyperprox' }],
  blocked: { total: 12, top: [{ ip: '203.0.113.9', remainingSec: 3600 }] },
  updatedAt: '2026-01-10T11:59:00Z',
}

test('set up dialog: CrowdSec leads with the network install, manual fields fold, no JSON or node:id anywhere', () => {
  assert.equal(setupLead('crowdsec', false), SETUP_LEADS.crowdsec); assert.equal(setupLead('crowdsec', true), null, 'connected: fields as usual, no lead'); assert.equal(setupLead('plex', false), null)
  const Lead = SETUP_LEADS.crowdsec
  const html = renderToStaticMarkup(<Lead onClose={() => {}} />)
  assert.match(html, /Install CrowdSec for your network/); assert.match(html, /href="\/plugins\/crowdsec\?network=install"/)
  const dialog = readFileSync(new URL('../app/plugins/page.tsx', import.meta.url), 'utf8')
  assert.match(dialog, /\{Lead && <Lead onClose=\{onClose\} \/>\}/, 'the lead comes before the fields')
  assert.match(dialog, /<details open=\{manual\}/, 'manual fields sit in a collapsed section'); assert.match(dialog, /useState\(!Lead\)/, 'collapsed when there is a lead')
  assert.match(dialog, /required=\{manual && s\.required/, 'folded fields never block the form')
  const manifest = readFileSync(new URL('../../api/src/plugins/crowdsec.ts', import.meta.url), 'utf8')
  assert.doesNotMatch(manifest, /Site names \(JSON\)|node:id|key: 'sites'|key: 'guest'/)
  for (const key of ['url', 'machine', 'password']) assert.match(manifest, new RegExp(`key: '${key}'[^\\n]*section: 'I already run CrowdSec'`))
  const page = readFileSync(new URL('../components/plugins/crowdsec/CrowdsecPage.tsx', import.meta.url), 'utf8')
  assert.doesNotMatch(page + html, /JSON|node:id/); assert.match(page, /<NetworkLead /); assert.match(page, /manualHref="\/plugins\?settings=crowdsec"/)
  const lead = renderToStaticMarkup(<NetworkLead onInstall={() => {}} manualHref="/plugins?settings=crowdsec" />)
  assert.match(lead, /<button[^>]*>Install CrowdSec for your network<\/button>/); assert.match(lead, /I already run CrowdSec/)
})

test('status panel: where it runs, what is protected, what is blocked, router and turn off for admins only', () => {
  const now = Date.parse('2026-01-10T12:00:00Z')
  const html = renderToStaticMarkup(<NetworkPanel st={NET} admin now={now} recvAt={now} onChanged={() => {}} onOff={() => {}} />)
  assert.match(html, /Container 145/); assert.match(html, /on pve-a · 10\.20\.0\.45/)
  assert.match(html, /Edge proxy · ports 80 and 443/); assert.match(html, /Blog/); assert.match(html, /not blocking there/)
  assert.match(html, />12</); assert.match(html, /203\.0\.113\.9/); assert.match(html, /1h 00m/)
  assert.match(html, /Self-test 1 h ago: sites answer through the proxy and you are not blocked\./)
  assert.match(html, /you, right now/); assert.match(html, /Tailscale/)
  assert.match(html, /Block at the router too…/); assert.match(html, /Turn off network protection…/)
  assert.doesNotMatch(html, /Turn it off/, 'nothing is turned off before the confirm is shown')
  const viewer = renderToStaticMarkup(<NetworkPanel st={NET} admin={false} now={now} recvAt={now} onChanged={() => {}} onOff={() => {}} />)
  assert.doesNotMatch(viewer, /Turn off|Block at the router/)
  const noRouter = renderToStaticMarkup(<NetworkPanel st={{ ...NET, router: { ...NET.router, available: false } }} admin now={now} recvAt={now} onChanged={() => {}} onOff={() => {}} />)
  assert.doesNotMatch(noRouter, /Block at the router/); assert.match(noRouter, /no MikroTik connected/)
  const keeping = renderToStaticMarkup(<NetworkPanel st={{ ...NET, router: { ...NET.router, enabled: true, confirmBy: '2026-01-10T12:01:35Z' } }} admin now={now} recvAt={now} onChanged={() => {}} onOff={() => {}} />)
  assert.match(keeping, /1:35/); assert.match(keeping, />Keep it</); assert.doesNotMatch(keeping, /Turn off network protection…/, 'one thing at a time while the router waits')
})

test('turn off: asks in the page first, danger styled, sent once confirmed, result outlives the panel', () => {
  const src = readFileSync(new URL('../components/plugins/crowdsec/Network.tsx', import.meta.url), 'utf8')
  assert.match(src, /asking === 'off' && <Ask busy=\{busy\} danger yes="Turn it off"/)
  assert.match(src, /onYes=\{\(\) => void turnOff\(\)\}/); assert.match(src, /post\('off'\)/); assert.match(src, /'POST', \{\}, IN_PAGE\)/)
  assert.match(src, /onOff\(\{ message: [^}]*removed[^}]*problems/)
  assert.doesNotMatch(src, /password|Bearer|apiKey/i)
})

test('network words and checks', () => {
  assert.equal(WHY_WORD.you, 'you, right now'); assert.equal(WHY_WORD.tailscale, 'Tailscale'); assert.equal(WHY_WORD.hyperprox, 'HyperProx itself'); assert.equal(WHY_WORD.lan, 'your own network')
  assert.equal(isCidr('10.20.0.45/24'), true); for (const bad of ['10.20.0.45', '10.20.0.300/24', '10.20.0.45/40', 'x/24']) assert.equal(isCidr(bad), false, bad)
  assert.equal(isAllowable('203.0.113.7'), true); assert.equal(isAllowable('203.0.113.0/24'), true); assert.equal(isAllowable('203.0.113'), false); assert.equal(isAllowable('a; b'), false)
  assert.deepEqual(planBody([' 203.0.113.7 ', '203.0.113.7', 'nope'], null), { allow: ['203.0.113.7'] })
  assert.deepEqual(planBody([], { ip: '10.20.0.45/24', gateway: '10.20.0.1' }), { ip: '10.20.0.45/24', gateway: '10.20.0.1' }); assert.deepEqual(planBody([], { ip: '', gateway: '' }), {})
  const plan: NetPlan = { central: null, proxy: null, allow: [], problems: [], steps: [], needsPlacement: true }
  assert.match(blocker(plan, { ip: '', gateway: '' }, false)!, /address with its size/); assert.match(blocker(plan, { ip: '10.20.0.45/24', gateway: '' }, false)!, /gateway/)
  assert.equal(blocker(plan, { ip: '10.20.0.45/24', gateway: '10.20.0.1' }, false), null); assert.match(blocker(plan, { ip: '10.20.0.45/24', gateway: '10.20.0.1' }, true)!, /Check the plan again/)
  assert.equal(blocker({ ...plan, needsPlacement: false }, { ip: '', gateway: '' }, false), null)
  const steps = (st: string[]) => ({ id: 'j', status: 'running' as const, message: null, rolledBack: false, startedAt: '', endedAt: null, steps: st.map((state, i) => ({ key: `k${i}`, label: 'x', state: state as any, detail: null })) })
  assert.deepEqual(jobProgress(steps(['done', 'skipped', 'running', 'waiting'])), { done: 1, total: 3 }); assert.deepEqual(jobProgress(null), { done: 0, total: 0 })
  const now = Date.parse('2026-01-10T12:00:00Z')
  assert.equal(keepLeft('2026-01-10T12:02:00Z', now), 120); assert.equal(keepLeft('2026-01-10T11:59:00Z', now), 0); assert.equal(keepLeft(null, now), 0)
  assert.equal(mmss(95), '1:35'); assert.equal(mmss(0), '0:00')
  assert.equal(routerPending({ ...NET.router, enabled: true, confirmBy: '2026-01-10T12:01:00Z' }, now), true); assert.equal(routerPending({ ...NET.router, enabled: true, confirmed: true, confirmBy: '2026-01-10T12:01:00Z' }, now), false)
  assert.match(routerRefusal('too_late', undefined), /undid the change by itself/); assert.equal(routerRefusal(undefined, 'Boom.'), 'Boom.')
})

test('behind a proxy: the install waits until the person\'s own address is confirmed and ticked', () => {
  const plan: NetPlan = { central: null, proxy: null, allow: [], problems: [], steps: [], needsPlacement: false, confirm: { seen: '10.20.0.31', suggested: '203.0.113.50', address: null, problem: 'You reach HyperProx through a proxy.' } }
  assert.match(blocker(plan, { ip: '', gateway: '' }, false)!, /through a proxy/)
  assert.equal(blocker({ ...plan, confirm: { ...plan.confirm!, address: '203.0.113.50', problem: null } }, { ip: '', gateway: '' }, false), null)
  // the confirmed address goes with the ticks; nothing is sent when it is not an address
  assert.deepEqual(planBody(['203.0.113.50'], null, '203.0.113.50'), { allow: ['203.0.113.50'], you: '203.0.113.50' })
  assert.deepEqual(planBody([], null, 'nope'), {}); assert.deepEqual(planBody([], null, null), {})
  assert.match(routerRefusal('already_on', 'Router blocking is already on.'), /already on/); assert.match(routerRefusal('busy', undefined), /being set up/)
  const flow = readFileSync(new URL('../components/plugins/crowdsec/Network.tsx', import.meta.url), 'utf8')
  assert.match(flow, /This is me: let it through/); assert.match(flow, /planBody\(ticked, [^)]*plan\?\.confirm \? you : null\)/)
})

test('a running network install is picked up again after a reload', () => {
  const page = readFileSync(new URL('../components/plugins/crowdsec/CrowdsecPage.tsx', import.meta.url), 'utf8')
  const flow = readFileSync(new URL('../components/plugins/crowdsec/Network.tsx', import.meta.url), 'utf8')
  // the status answer names the running job; the page opens the flow on it, and the flow reads that job and polls it
  assert.match(page, /net\?\.job/); assert.match(page, /<NetworkFlow [^>]*resume=\{resume\}/)
  assert.match(flow, /if \(!resume\) return/); assert.match(flow, /\$\{NET\}\/jobs\/\$\{encodeURIComponent\(resume\)\}/)
})
