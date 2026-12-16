// =============================================================================
//  Plug-in — Docs
//
//  Looks after the documentation websites made from the Docs site (Starlight) recipe: when each was last built and whether
//  it worked, how many pages it has, when its search index was built, broken links between its pages, and pages whose
//  screenshots are older than the current release. Rebuild and re-take-screenshots buttons live on the plug-in's page
//  (routes/docs.ts: confirmed, audited, never for API tokens). The numbers are read inside each site's own container by
//  its docs-status tool, through lib/starlight/service.ts; this plug-in has no address or login of its own (coreTransport).
// =============================================================================

import { PluginNotConfigured, setPluginTransport, type Plugin, type PluginContext, type PluginDetail, type PluginTileData } from '../lib/plugin-host'
import type { DocsOverview } from '../lib/starlight/service'

const n = (v: number) => v.toLocaleString('en-US')
const plural = (v: number, one: string, many = `${one}s`) => `${n(v)} ${v === 1 ? one : many}`

export function tileOf(o: DocsOverview): PluginTileData {
  const sites = o.sites
  const pages = sites.reduce((a, s) => a + (s.pages ?? 0), 0)
  const failed = sites.filter(s => s.build.state === 'failed' || !s.reachable).length
  const broken = sites.reduce((a, s) => a + s.links.brokenCount, 0)
  const stale = sites.reduce((a, s) => a + s.shots.stalePages.length, 0)
  const tone = sites.some(s => s.tone === 'bad') ? 'bad' : sites.some(s => s.tone === 'warn') ? 'warn' : 'good'
  return {
    headline: failed ? `${plural(failed, 'site')} need a look` : stale || broken ? `${plural(sites.length, 'docs site')}, a few things to fix` : `${plural(sites.length, 'docs site')}, all built`,
    rows: [
      { label: 'Pages', value: n(pages) },
      { label: 'Failed builds', value: n(failed), tone: failed ? 'bad' : 'good' },
      { label: 'Broken links', value: n(broken), tone: broken ? 'warn' : 'good' },
      { label: 'Old screenshots', value: `${plural(stale, 'page')}`, tone: stale ? 'warn' : 'good' },
    ],
    tone,
  }
}

export function detailOf(o: DocsOverview): PluginDetail {
  return {
    stats: [
      { label: 'Docs sites', value: n(o.sites.length) },
      { label: 'Pages', value: n(o.sites.reduce((a, s) => a + (s.pages ?? 0), 0)) },
      { label: 'Broken links', value: n(o.sites.reduce((a, s) => a + s.links.brokenCount, 0)) },
      { label: 'Pages with old screenshots', value: n(o.sites.reduce((a, s) => a + s.shots.stalePages.length, 0)) },
    ],
    tables: [],
    readings: o.sites.map(s => `${s.name}: ${s.reachable ? `${s.pages ?? 0} pages, last build ${s.build.state}` : 'its container could not be read'}${s.issues.length ? `; ${s.issues.join(' ')}` : ''}`),
  }
}

async function service() { return (await import('../lib/starlight/service')).docsService() }

export const docsPlugin: Plugin = {
  manifest: {
    id: 'docs',
    name: 'Docs',
    about: 'Looks after your documentation websites: when each was last built and whether it worked, how many pages it has, whether its search is up to date, broken links, and screenshots that are older than the latest release. It can rebuild a site and take its screenshots again.',
    description: 'Status of the Docs sites (Starlight) you installed from the Catalogue: last build and result, page count, search index, broken internal links and stale screenshots; rebuild and re-take screenshots behind the confirm step.',
    kind: 'device',
    icon: '📚',
    baseUrlSetting: 'url',
    coreTransport: true,
    auth: { kind: 'none' },
    settings: [],
  },
  needsWhat: 'a Docs site (Starlight) installed from the Catalogue',
  async isConfigured() { return (await (await service()).overview()).sites.length > 0 },
  async load(ctx: PluginContext): Promise<PluginTileData> {
    const o: DocsOverview = await ctx.get('/readings')
    if (!o.sites.length) throw new PluginNotConfigured('Not configured yet: install a Docs site (Starlight) from the Catalogue.')
    return tileOf(o)
  },
  async detail(ctx: PluginContext): Promise<PluginDetail> {
    const o: DocsOverview = await ctx.get('/readings')
    if (!o.sites.length) throw new PluginNotConfigured('Not configured yet: install a Docs site (Starlight) from the Catalogue.')
    return detailOf(o)
  },
  async summary() {
    const o = await (await service()).overview()
    return {
      title: 'Docs',
      lines: o.sites.length ? o.sites.map(s => `${s.name}: ${s.reachable ? `${s.pages ?? 0} pages, build ${s.build.state}` : 'not reachable'}${s.issues.length ? ` (${s.issues[0]})` : ''}`) : ['No docs sites yet.'],
    }
  },
}

setPluginTransport('docs', async (method, path) => {
  if (method !== 'GET') throw new Error('The Docs plug-in card only reads.')
  if (path === '/readings') return (await service()).overview()
  throw new Error('That is not something the Docs plug-in may read.')
})
