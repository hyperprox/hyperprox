// CrowdSec page: the pure rules (countdowns, ages, where an attacker sits, bar widths, which text is an address) and the
// rendered pieces; the page is registered and carries no secret. Invented names and documentation addresses.
//   cd apps/frontend && node ../api/node_modules/tsx/dist/cli.mjs --tsconfig test/tsconfig.json --test test/crowdsec-page.test.tsx
import "./css-stub"
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { ago, angleOf, autoProxy, compact, countdown, drain, looksLikeAddress, proxyNote, share, siteNote, forSite, forHost, hostsText, SITE_WORD, type Site } from '../components/plugins/crowdsec/logic'

test('ages and countdowns', () => {
  const now = Date.parse('2026-01-10T12:00:00Z')
  assert.equal(ago('2026-01-10T11:59:30Z', now), '30 s ago'); assert.equal(ago('2026-01-10T11:50:00Z', now), '10 min ago'); assert.equal(ago('2026-01-10T07:00:00Z', now), '5 h ago'); assert.equal(ago('nope', now), '--')
  assert.equal(countdown(587, 0, 0), '9m 47s'); assert.equal(countdown(587, 0, 10_000), '9m 37s', 'it runs down by itself between readings')
  assert.equal(countdown(14340, 0, 0), '3h 59m'); assert.equal(countdown(3 * 86400 + 7200, 0, 0), '3d 2h'); assert.equal(countdown(5, 0, 60_000), '0s')
  assert.equal(drain(100, 0, 0, 200), 0.5); assert.equal(drain(100, 0, 200_000, 200), 0); assert.equal(drain(10, 0, 0, 0), 0)
})

test('shield dots stay put, bars compare, numbers are short', () => {
  assert.equal(angleOf('203.0.113.9'), angleOf('203.0.113.9')); assert.ok(angleOf('203.0.113.9') >= 0 && angleOf('203.0.113.9') < 360); assert.notEqual(angleOf('203.0.113.9'), angleOf('198.51.100.4'))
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

test('site cards: quiet says no attacks seen, never offline; the feed narrows to one site', () => {
  const site = (o: Partial<Site>): Site => ({ machine: 'm1', short: 'm1', name: 'Site A', named: true, guest: null, method: null, local: false, status: 'quiet', lastSeen: null, attacks24h: 0, bans: 0, wouldBan: 0, scenarios: [], hosts: [], hostsMore: 0, labelHosts: [], seenAtProxy: null, ...o })
  assert.match(siteNote(site({ status: 'quiet', method: 'nginx bouncer' })), /No attacks seen in 7 days/)
  assert.doesNotMatch(siteNote(site({})) + SITE_WORD.quiet, /offline|down/i)
  assert.match(siteNote(site({ status: 'watching' })), /no blocking method is set/); assert.match(siteNote(site({ status: 'protected', method: 'Apache blocklist' })), /Blocking with Apache blocklist/)
  const rows = [{ machine: 'a', n: 1 }, { machine: 'b', n: 2 }, { machine: 'a', n: 3 }]
  assert.deepEqual(forSite(rows, 'a').map(r => r.n), [1, 3]); assert.equal(forSite(rows, null).length, 3)
  const cards = readFileSync(new URL('../components/plugins/crowdsec/SiteCards.tsx', import.meta.url), 'utf8')
  assert.match(cards, /\/api\/plugins\/crowdsec/); assert.match(cards, /Name this site/)
})

test('per website: the feed narrows to one host, "" is the alerts with no host, null is everything', () => {
  const rows = [{ host: 'a.example.com', n: 1 }, { host: '', n: 2 }, { host: 'a.example.com', n: 3 }, { host: 'b.example.com', n: 4 }]
  assert.deepEqual(forHost(rows, 'a.example.com').map(r => r.n), [1, 3]); assert.deepEqual(forHost(rows, '').map(r => r.n), [2]); assert.equal(forHost(rows, null).length, 4)
  assert.equal(hostsText(['a.example.com', 'b.example.com']), 'a.example.com, b.example.com')
  const cards = readFileSync(new URL('../components/plugins/crowdsec/SiteCards.tsx', import.meta.url), 'utf8')
  assert.match(cards, /Sites behind the proxy/); assert.match(cards, /Show quiet sites/); assert.match(cards, /Seen at the proxy/); assert.match(cards, /hosts: hosts\.trim\(\)/)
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
