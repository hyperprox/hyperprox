// CrowdSec page: the pure rules (countdowns, ages, where an attacker sits, bar widths, which text is an address) and the
// rendered pieces; the page is registered and carries no secret. Invented names and documentation addresses.
//   cd apps/frontend && node ../api/node_modules/tsx/dist/cli.mjs --tsconfig test/tsconfig.json --test test/crowdsec-page.test.tsx
import "./css-stub"
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { ago, autoProxy, compact, countdown, drain, looksLikeAddress, proxyNote, share, siteNote, hostsText, guardWord, heatOf, heatLevel, forDomain, layerName, realSites, moreNamesText, SITE_WORD, type Domain, type Site } from '../components/plugins/crowdsec/logic'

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
