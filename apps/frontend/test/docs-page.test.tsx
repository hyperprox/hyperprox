// Docs page: the pure rules (ages, build times, the screenshot strip, link health) and the page's wiring: registered,
// every change goes through the server, no secret. Invented names.
//   cd apps/frontend && node ../api/node_modules/tsx/dist/cli.mjs --tsconfig test/tsconfig.json --test test/docs-page.test.tsx
import "./css-stub"
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { ago, capped, linkHealth, seconds, shotCounts, sourceWord, stripWidths, pageWord, type DocsSite } from '../components/plugins/docs/logic'

const site = (o: Partial<DocsSite> = {}): DocsSite => ({
  id: 's1', name: 'Atlas handbook', url: 'https://docs.example.com', guest: 'node-a:101', git: null, reachable: true, error: null,
  build: { state: 'ok', at: 0, seconds: 11, commit: null, error: null, servingSince: 0 }, pages: 12,
  search: { builtAt: 0, pages: 12, version: '1.6.0' }, links: { checked: 100, brokenCount: 0, broken: [] },
  shots: { total: 4, fresh: 3, stalePages: [], okPages: 3, problems: [] }, release: { version: '2.4.0', date: '2026-12-01' }, tone: 'good', issues: [], ...o,
})

test('ages and build times', () => {
  const now = 1_000_000_000
  assert.equal(ago(now - 10_000, now), 'just now'); assert.equal(ago(now - 4 * 60_000, now), '4 min ago'); assert.equal(ago(now - 3 * 3_600_000, now), '3 h ago'); assert.equal(ago(now - 2 * 86_400_000, now), '2 d ago')
  assert.equal(ago(null, now), 'never')
  assert.equal(seconds(11), '11 s'); assert.equal(seconds(125), '2 min 05 s'); assert.equal(seconds(null), '--')
})

test('screenshot strip: fresh, old and missing add up to the whole, and an empty site has none', () => {
  const stalePages = [{ slug: 'a', path: 'a.md', title: 'A', stale: true, shots: [{ id: 'x', state: 'stale' as const, takenAt: 't' }, { id: 'y', state: 'fresh' as const, takenAt: 't' }] }, { slug: 'b', path: 'b.md', title: 'B', stale: true, shots: [{ id: 'z', state: 'missing' as const, takenAt: null }] }]
  const c = shotCounts({ total: 4, fresh: 2, stalePages, okPages: 1, problems: [] })
  assert.deepEqual(c, { fresh: 2, stale: 1, missing: 1, total: 4 })
  const w = stripWidths(c)
  assert.equal(w.fresh + w.stale + w.missing, 100); assert.equal(w.fresh, 50)
  assert.deepEqual(stripWidths({ fresh: 0, stale: 0, missing: 0, total: 0 }), { fresh: 0, stale: 0, missing: 0 })
})

test('link health, page word, source line, caps', () => {
  assert.equal(linkHealth({ checked: 0, brokenCount: 0, broken: [] }), 100); assert.equal(linkHealth({ checked: 200, brokenCount: 2, broken: [] }), 99); assert.equal(linkHealth({ checked: 4, brokenCount: 9, broken: [] }), 0)
  assert.equal(pageWord(site()), '12'); assert.equal(pageWord(site({ pages: null })), '--')
  assert.match(sourceWord(site()), /own container/)
  assert.match(sourceWord(site({ git: { project: 'team/handbook', branch: 'main', mode: 'webhook', webUrl: null } })), /team\/handbook · main · rebuilds on push/)
  assert.deepEqual(capped([1, 2, 3, 4], 3), { shown: [1, 2, 3], more: 1 })
})

test('the page is registered, asks the server for every change and holds no secret; no plain table', () => {
  const page = readFileSync(new URL('../components/plugins/docs/DocsPage.tsx', import.meta.url), 'utf8')
  const cards = readFileSync(new URL('../components/plugins/docs/SiteCards.tsx', import.meta.url), 'utf8')
  assert.doesNotMatch(page + cards, /password\s*[:=]\s*['"`]|Bearer|<table/)
  assert.match(readFileSync(new URL('../app/plugins/[id]/page.tsx', import.meta.url), 'utf8'), /params\.id === 'docs'\) return <DocsPage/)
  assert.match(page, /\/api\/plugins\/docs/)
  for (const a of ['rebuild', 'shots', 'open']) assert.match(cards, new RegExp(`\\$\\{API\\}/${a === 'open' ? 'open' : '\\$\\{kind\\}'}`))
  for (const w of ['Rebuild', 'Re-take screenshots', 'Open site', 'Open in GitLab']) assert.match(cards, new RegExp(w))
})
