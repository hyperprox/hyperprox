// CrowdSec: sites merged per website (domain). The proxy and a site's own agent both see a domain; the page draws one
// tile for it. Invented names (example.net) and documentation addresses.
//   cd apps/api && node --import tsx --test test/crowdsec-domains.test.ts
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { deriveDomains, deriveSites, isProxyMachine, parseSiteLabels, readOverview, type LapiClient } from '../src/lib/crowdsec/service'

const NOW = Date.parse('2026-01-10T12:00:00Z')
const iso = (secAgo: number) => new Date(NOW - secAgo * 1000).toISOString()
let n = 0
const hit = (machine: string, host: string | null, secAgo: number, o: Record<string, unknown> = {}) => ({
  id: ++n, machine_id: machine, scenario: 'crowdsecurity/http-probing', start_at: iso(secAgo), source: { ip: '203.0.113.9', cn: 'RU' },
  events: host === null ? [] : [{ meta: [{ key: 'target_fqdn', value: host }] }], decisions: [{ duration: '4h', origin: 'crowdsec' }], ...o,
})
const LABELS = JSON.stringify({
  proxy1: { name: 'Edge proxy', guest: 'node-a:101', method: 'proxy bouncer', hosts: [] },
  blog1: { name: 'Blog', guest: 'node-b:210', method: 'nginx bouncer', hosts: ['blog.example.net'] },
  shop1: { name: 'Shop', guest: '', method: 'Apache blocklist', hosts: ['shop.example.net'] },
})
const domains = (week: any[], labels = LABELS) => deriveDomains(deriveSites({ week, recent: week, blocks: [], now: NOW, labels: parseSiteLabels(labels) }))

test('domains: a website seen by the proxy and by its own agent is one entry with both layers', () => {
  const week = [
    hit('proxy1', 'blog.example.net', 60), hit('proxy1', 'blog.example.net', 120), hit('proxy1', 'blog.example.net', 180), hit('proxy1', 'www.example.net', 300),
    hit('blog1', 'blog.example.net', 90),
  ]
  const d = domains(week)
  assert.deepEqual(d.map(x => x.domain), ['blog.example.net', 'www.example.net', 'shop.example.net'], 'busiest first; the quiet labelled site is still listed')
  const blog = d[0]
  assert.equal(d.filter(x => x.domain === 'blog.example.net').length, 1, 'never two entries for one website')
  assert.deepEqual(blog.layers.map(l => [l.kind, l.machine, l.attacks24h]), [['proxy', 'proxy1', 3], ['own', 'blog1', 1]])
  assert.equal(blog.attacks24h, 3, 'the larger layer, not the sum: both layers flag the same visitors')
  assert.equal(blog.lastAttack, iso(60)); assert.equal(blog.top?.count, 3)
  assert.deepEqual(d[1].layers.map(l => l.kind), ['proxy'], 'a website with no own agent has only the proxy layer')
  assert.deepEqual(d[2].layers.map(l => [l.kind, l.machine, l.attacks24h]), [['own', 'shop1', 0]]); assert.equal(d[2].lastAttack, null)
})

test('domains: which machine is the proxy', () => {
  const views = deriveSites({ week: [hit('proxy1', 'a.example.net', 60), hit('proxy1', 'b.example.net', 60), hit('blog1', 'blog.example.net', 60), hit('solo', 'solo.example.net', 60)], now: NOW, blocks: [], labels: parseSiteLabels(LABELS) })
  const by = Object.fromEntries(views.map(v => [v.machine, v]))
  assert.equal(isProxyMachine(by.proxy1), true, 'two websites it was not told it owns')
  assert.equal(isProxyMachine(by.blog1), false, 'its one website is its own')
  assert.equal(isProxyMachine(by.solo), false, 'a single unlabelled website is not enough to call it a proxy')
  assert.equal(isProxyMachine({ ...by.solo, name: 'Edge proxy' }), true, 'unless its name says so')
})

test('domains: no machine id ever becomes a name; alerts with no website are kept under a plain name', () => {
  const raw = '0123456789abcdef0123456789abcdef'
  const d = domains([hit(raw, null, 60), hit('proxy1', null, 60), hit('proxy1', 'a.example.net', 60), hit('proxy1', 'b.example.net', 60)])
  assert.ok(d.every(x => !x.domain.includes('0123456789')), JSON.stringify(d.map(x => x.domain)))
  assert.ok(d.some(x => x.domain === 'Unnamed site' && x.layers[0].machine === raw && x.layers[0].kind === 'own'))
  assert.ok(d.some(x => x.domain === 'unknown host' && x.layers[0].kind === 'proxy'))
  const named = domains([hit('blog1', null, 60)])
  assert.deepEqual(named.find(x => x.layers.some(l => l.machine === 'blog1'))!.domain, 'blog.example.net', 'its saved website name stands in when an alert carries none')
})

test('domains: a named own site with no website names is one entry under its name, merged with a proxy row of the same name', () => {
  const labels = JSON.stringify({ site1: { name: 'main.example.net', guest: '', method: 'nginx bouncer', hosts: [] }, proxy1: { name: 'Edge proxy', guest: '', method: '', hosts: [] } })
  const week = [hit('site1', 'main.example.net', 60), hit('proxy1', 'main.example.net', 30), hit('proxy1', 'other.example.net', 30), hit('proxy1', 'third.example.net', 30)]
  const d = domains(week, labels)
  const main = d.filter(x => x.domain === 'main.example.net')
  assert.equal(main.length, 1); assert.deepEqual(main[0].layers.map(l => l.kind), ['proxy', 'own'])
  const silent = domains([], JSON.stringify({ site1: { name: 'Quiet site', guest: '', method: '', hosts: [] } }))
  assert.deepEqual(silent.map(x => [x.domain, x.attacks24h]), [['Quiet site', 0]])
})

test('overview carries sites and domains; the sites are unchanged', async () => {
  const alerts = [hit('proxy1', 'blog.example.net', 60), hit('proxy1', 'www.example.net', 90), hit('blog1', 'blog.example.net', 70)]
  const lapi: LapiClient = { async get(path: string) { return path.includes('/v1/decisions') ? [] : alerts } } as any
  const o = await readOverview(lapi, { allowlist: false, now: () => NOW, sites: LABELS })
  assert.ok(o.sites.some(s => s.machine === 'blog1')); assert.equal(o.domains.find(d => d.domain === 'blog.example.net')!.layers.length, 2)
})
