// Demo fixtures: the Docs plug-in (its page is /plugins/docs). Invented sites, pages and addresses only.
// Shapes follow apps/api/src/lib/starlight/docs.ts (DocsSiteView) and apps/frontend/components/plugins/docs/logic.ts.
import type { FixtureRoute } from './types'
import { iso, MIN, HOUR, DAY, DOMAIN } from './data'

const ok = (data: unknown) => ({ success: true, data })

export const DOCS_PLUGIN = {
  id: 'docs', name: 'Docs', icon: '📚', kind: 'device', coreTransport: true, baseUrlSetting: 'url', auth: { kind: 'none' }, settings: [] as unknown[],
  description: 'Status of the Docs sites (Starlight) you installed from the Catalogue: last build and result, page count, search index, broken internal links and stale screenshots; rebuild and re-take screenshots behind the confirm step.',
}

const page = (slug: string, title: string, stale: boolean, shots: Array<[string, 'fresh' | 'stale' | 'missing']>) => ({
  slug, path: slug === 'index' ? 'index.mdx' : `${slug}.md`, title, stale,
  shots: shots.map(([id, state]) => ({ id, state, takenAt: state === 'missing' ? null : iso(state === 'stale' ? 41 * DAY : 2 * DAY) })),
})

function overview() {
  const guide = [
    page('guides-first-steps', 'First steps', false, [['home', 'fresh'], ['sign-in', 'fresh']]),
    page('guides-add-a-site', 'Add a site', true, [['wizard', 'stale'], ['done', 'stale']]),
    page('guides-backups', 'Backups', true, [['schedule', 'missing']]),
    page('guides-search', 'Search', false, [['box', 'fresh']]),
  ]
  const stale = guide.filter(p => p.stale)
  return {
    gitlab: true, readAt: Date.now(),
    sites: [
      {
        id: 'docs-1', name: 'Atlas handbook', url: `https://docs.${DOMAIN}`, guest: 'pve-b:151',
        git: { project: 'team/handbook', branch: 'main', mode: 'webhook', webUrl: `https://git.${DOMAIN}/team/handbook` },
        reachable: true, error: null,
        build: { state: 'ok', at: Date.now() - 38 * MIN, seconds: 11, commit: 'a41c9e2', error: null, servingSince: Date.now() - 38 * MIN },
        pages: 42, search: { builtAt: Date.now() - 38 * MIN, pages: 42, version: '1.6.0' },
        links: { checked: 311, brokenCount: 3, broken: [{ page: '/guides/add-a-site/', href: '/reference/old-wizard/' }, { page: '/guides/backups/', href: '/guides/restore/' }, { page: '/guides/backups/', href: '/guides/restore-a-guest/' }] },
        shots: { total: 9, fresh: 6, stalePages: stale, okPages: 2, problems: [] },
        release: { version: '2.4.0', date: '2026-12-01' },
        tone: 'warn',
        issues: ['3 broken internal links.', '2 pages have screenshots older than the current release.'],
      },
      {
        id: 'docs-2', name: 'Field notes', url: `https://notes.${DOMAIN}`, guest: 'pve-a:152', git: null,
        reachable: true, error: null,
        build: { state: 'failed', at: Date.now() - 3 * HOUR, seconds: 6, commit: null, error: 'src/content/docs/setup.md: unexpected end of the front matter', servingSince: Date.now() - 2 * DAY },
        pages: 17, search: { builtAt: Date.now() - 2 * DAY, pages: 17, version: '1.6.0' },
        links: { checked: 90, brokenCount: 0, broken: [] },
        shots: { total: 0, fresh: 0, stalePages: [], okPages: 0, problems: [] },
        release: null,
        tone: 'bad',
        issues: ['The last build failed: src/content/docs/setup.md: unexpected end of the front matter. The earlier site is still being served.'],
      },
    ],
  }
}

export const DOCS_TILE = { ok: true, headline: '1 site needs a look', tone: 'bad', rows: [{ label: 'Pages', value: '59' }, { label: 'Failed builds', value: '1', tone: 'bad' }, { label: 'Broken links', value: '3', tone: 'warn' }, { label: 'Old screenshots', value: '2 pages', tone: 'warn' }] }

export const DOCS_ROUTES: FixtureRoute[] = [
  { path: '/api/plugins/docs/overview', get: () => ok(overview()) },
]
