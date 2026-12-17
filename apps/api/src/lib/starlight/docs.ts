// =============================================================================
//  HyperProx — reading a Docs site: page headers, screenshot lists and the status its container reports
//
//  The checks here are the same as the ones in the container's tools (lib/starlight/tools.ts DOCS_LIB_FACTORY), which run
//  where the pages are; test/docs-site.test.ts runs both over the same inputs and demands the same answers. This file is
//  the TypeScript side: the plug-in, the routes and the tests read headers and status with it.
//
//  A page lists the screenshots HyperProx can take again in its header (the same format the HyperProx guides use):
//
//    shots:
//      - id: dashboard                       # unique on the page
//        url: /dashboard                     # a path (put on the "base" address in src/data/release.json) or a full http(s) address
//        file: dashboard.webp                # optional: saved as src/assets/shots/<file> (.png, .jpg or .webp); default <page>-<id>.png
//        selector: "#main-card"              # optional: capture this element (default: main) ...
//        crop: [248, 410, 1140, 490]         # ... or this box, x, y, width, height (clip is the older name) ...
//        click: 'button:has-text("Jobs")'    # optional: click this first (one selector, or a list)
//        mark: "#save"                       # optional: outline this control in the picture
//        viewport: { width: 1440, height: 900 }   # optional, 1440 by 900 when left out
//        wait: ".loaded"                     # optional: wait for this element first
//
//  The full format is in docs/docs-site.md.
// =============================================================================

import YAML from 'yaml'

export interface ShotBox { x: number; y: number; width: number; height: number }
export interface Shot { id: string; url: string; file?: string; selector?: string; crop?: ShotBox; click?: string[]; mark?: string; viewport?: { width: number; height: number }; wait?: string }

export const SHOT_ID = /^[a-z0-9][a-z0-9-]{0,39}$/
export const MAX_SHOTS = 20
export const MAX_CLICKS = 5
export const SHOT_FILE = /^[A-Za-z0-9][A-Za-z0-9._-]*(\/[A-Za-z0-9][A-Za-z0-9._-]*)*\.(png|jpe?g|webp)$/i
const SHOT_KEYS = ['id', 'url', 'file', 'selector', 'crop', 'clip', 'click', 'mark', 'viewport', 'wait']

const isInt = (v: unknown, min: number, max: number): boolean => typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max
const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v)
const badSelector = (v: unknown): boolean => typeof v !== 'string' || !v.trim() || v.length > 200 || /[\u0000-\u001f\u007f]/.test(v)

/** A crop box as { x, y, width, height }, from [x, y, width, height] or the older { x, y, width, height }; null when it is neither. */
export function boxOf(v: unknown): ShotBox | null {
  let b: ShotBox | null = null
  if (Array.isArray(v) && v.length === 4) b = { x: v[0], y: v[1], width: v[2], height: v[3] }
  else if (isObj(v) && Object.keys(v).every(k => ['x', 'y', 'width', 'height'].includes(k))) b = { x: v.x as number, y: v.y as number, width: v.width as number, height: v.height as number }
  if (!b || !isInt(b.x, 0, 10000) || !isInt(b.y, 0, 10000) || !isInt(b.width, 1, 4000) || !isInt(b.height, 1, 4000)) return null
  return b
}
/** The selectors a click setting names: one, or a list of up to five; null when it is neither. */
export function clicksOf(v: unknown): string[] | null {
  const l = typeof v === 'string' ? [v] : v
  if (!Array.isArray(l) || !l.length || l.length > MAX_CLICKS || l.some(badSelector)) return null
  return l.slice() as string[]
}

/** The problems with one shot, in plain words; none means it can be taken. */
export function shotProblems(s: unknown): string[] {
  const out: string[] = []
  if (!isObj(s)) return ['A shot is a list of settings: id, url and so on.']
  for (const k of Object.keys(s)) if (!SHOT_KEYS.includes(k)) out.push(`"${k}" is not a shot setting.`)
  if (typeof s.id !== 'string' || !SHOT_ID.test(s.id)) out.push('id is lower-case letters, digits and dashes, up to 40 characters.')
  if (typeof s.url !== 'string' || s.url.length > 500 || /[\s\\]/.test(s.url)) out.push('url is an http or https address, or a path that starts with a slash, with no spaces, up to 500 characters.')
  else if (s.url.startsWith('/')) {
    if (s.url.startsWith('//')) out.push('url is an http or https address, or a path that starts with one slash.')
  } else {
    let u: URL | null = null
    try { u = new URL(s.url) } catch { out.push('url is not a web address.') }
    if (u) {
      if (u.protocol !== 'http:' && u.protocol !== 'https:') out.push('url must start with http:// or https://, or be a path that starts with a slash.')
      if (u.username || u.password) out.push('url must not hold a user name or password.')
    }
  }
  if (s.file !== undefined && (typeof s.file !== 'string' || s.file.length > 100 || !SHOT_FILE.test(s.file))) out.push('file is a name inside src/assets/shots, with no ".." and no leading slash, ending in .png, .jpg or .webp.')
  if (s.selector !== undefined && badSelector(s.selector)) out.push('selector is one CSS selector, up to 200 characters.')
  if (s.wait !== undefined && badSelector(s.wait)) out.push('wait is one CSS selector, up to 200 characters.')
  if (s.mark !== undefined && badSelector(s.mark)) out.push('mark is one CSS selector, up to 200 characters.')
  if (s.click !== undefined && !clicksOf(s.click)) out.push(`click is one CSS selector, or a list of up to ${MAX_CLICKS}, each up to 200 characters.`)
  if (s.crop !== undefined && s.clip !== undefined) out.push('use either crop or clip, not both (clip is the older name for crop).')
  for (const [name, v] of [['crop', s.crop], ['clip', s.clip]] as const) {
    if (v !== undefined && !boxOf(v)) out.push(`${name} is x, y, width, height as whole numbers: [x, y, width, height]. x and y are 0 to 10000, width and height 1 to 4000.`)
  }
  if (s.selector !== undefined && (s.crop !== undefined || s.clip !== undefined)) out.push('use either selector or crop, not both.')
  if (s.viewport !== undefined) {
    const v = s.viewport
    if (!isObj(v) || Object.keys(v).some(k => k !== 'width' && k !== 'height') || !isInt(v.width, 320, 3840) || !isInt(v.height, 240, 2160)) {
      out.push('viewport is whole numbers width (320 to 3840) and height (240 to 2160).')
    }
  }
  return out
}

/** The header of a Markdown file: its data, or why it could not be read. */
export function frontMatter(text: string): { data: Record<string, unknown>; error: string | null } {
  const m = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(String(text))
  if (!m) return { data: {}, error: null }
  try {
    const d = YAML.parse(m[1])
    return { data: isObj(d) ? d : {}, error: null }
  } catch { return { data: {}, error: 'The page header is not valid YAML.' } }
}

/** The page's name in file names: its path under src/content/docs, without the extension, slashes as dashes. The home page is index. */
export function pageSlug(rel: string): string {
  const p = String(rel).replace(/\\/g, '/').replace(/\.(mdx|md|markdown)$/i, '').replace(/(^|\/)index$/, '')
  return p.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'index'
}

const normal = (s: Shot & { clip?: unknown }): Shot => {
  const box = boxOf(s.crop !== undefined ? s.crop : s.clip)
  return {
    id: s.id, url: s.url,
    ...(s.file !== undefined ? { file: s.file } : {}),
    ...(s.selector !== undefined ? { selector: s.selector } : {}),
    ...(box ? { crop: box } : {}),
    ...(s.click !== undefined ? { click: clicksOf(s.click)! } : {}),
    ...(s.mark !== undefined ? { mark: s.mark } : {}),
    ...(s.viewport !== undefined ? { viewport: { width: s.viewport.width, height: s.viewport.height } } : {}),
    ...(s.wait !== undefined ? { wait: s.wait } : {}),
  }
}

export interface PageShots { slug: string; title: string; shots: Shot[]; problems: string[] }

export interface ShotPolicy { base: string; baseHost: string; hosts: string[]; explicit: string[] }

/** Which hosts the screenshot browser may visit, from src/data/release.json: the host of "base", and the hosts in "shotHosts". */
export function shotPolicy(rel: unknown): ShotPolicy {
  const out: ShotPolicy = { base: '', baseHost: '', hosts: [], explicit: [] }
  if (!isObj(rel)) return out
  if (typeof rel.base === 'string' && rel.base.length <= 300 && /^https?:\/\/[^\s@\\]+$/i.test(rel.base)) {
    try {
      const u = new URL(rel.base)
      out.base = u.origin + u.pathname.replace(/\/+$/, '')
      out.baseHost = u.hostname.toLowerCase().replace(/^\[|\]$/g, '')
    } catch { /* not an address: no base */ }
  }
  for (const h of (Array.isArray(rel.shotHosts) ? rel.shotHosts : []).slice(0, 20)) {
    if (typeof h !== 'string') continue
    const x = h.trim().toLowerCase()
    if (x && x.length <= 253 && /^[a-z0-9.:-]+$/.test(x) && !out.explicit.includes(x)) out.explicit.push(x)
  }
  out.hosts = out.explicit.slice()
  if (out.baseHost && !out.hosts.includes(out.baseHost)) out.hosts.unshift(out.baseHost)
  return out
}
export function hostOf(url: string): string { try { return new URL(url).hostname.toLowerCase().replace(/^\[|\]$/g, '') } catch { return '' } }
/** The reason a shot's address is not allowed, or ''. A path goes to the base; a full address must be on a host the site names. */
export function shotHostProblem(url: unknown, policy: ShotPolicy | undefined): string {
  if (!policy || typeof url !== 'string') return ''
  if (url.startsWith('/')) return policy.base ? '' : 'url is a path, and src/data/release.json has no "base" address to put it on.'
  const h = hostOf(url)
  if (!h || !policy.hosts.includes(h)) return `url goes to ${h || 'an unknown host'}, which src/data/release.json does not name as "base" or list in "shotHosts".`
  return ''
}
/** True for an address that is not a public one: this machine, a private network, link-local (cloud metadata), multicast; anything unreadable counts. */
export function isPrivateAddress(input: string): boolean {
  const ip = String(input).toLowerCase().replace(/^\[|\]$/g, '')
  const mapped = /^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(ip)
  if (mapped) return isPrivateAddress(mapped[1])
  const hexm = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(ip)
  if (hexm) { const a = parseInt(hexm[1], 16), b = parseInt(hexm[2], 16); return isPrivateAddress([a >> 8, a & 255, b >> 8, b & 255].join('.')) }
  const m4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip)
  if (m4) {
    const o = m4.slice(1).map(Number)
    if (o.some(n => n > 255)) return true
    return o[0] === 0 || o[0] === 10 || o[0] === 127 || (o[0] === 169 && o[1] === 254) || (o[0] === 172 && o[1] >= 16 && o[1] <= 31) ||
      (o[0] === 192 && o[1] === 168) || (o[0] === 100 && o[1] >= 64 && o[1] <= 127) || (o[0] === 192 && o[1] === 0 && o[2] === 0) || o[0] >= 224
  }
  if (ip.includes(':') && /^[0-9a-f:]+$/.test(ip)) return ip === '::' || ip === '::1' || /^f[cd]/.test(ip) || /^fe[89ab]/.test(ip) || /^ff/.test(ip)
  return true
}

/** What one page lists: its slug, title, valid shots, and the problems with the rest. */
export function pageShots(text: string, rel: string, policy?: ShotPolicy): PageShots {
  const fm = frontMatter(text), slug = pageSlug(rel), problems: string[] = [], shots: Shot[] = [], seen = new Set<string>()
  if (fm.error) problems.push(fm.error)
  const raw = fm.data.shots
  if (raw !== undefined) {
    if (!Array.isArray(raw)) problems.push('shots must be a list.')
    else {
      if (raw.length > MAX_SHOTS) problems.push(`A page can list up to ${MAX_SHOTS} shots.`)
      raw.slice(0, MAX_SHOTS).forEach((s, i) => {
        const p = shotProblems(s)
        if (!p.length) { const hp = shotHostProblem((s as Shot).url, policy); if (hp) p.push(hp) }
        if (!p.length && seen.has((s as Shot).id)) p.push(`id "${(s as Shot).id}" is used twice on this page.`)
        if (p.length) for (const m of p) problems.push(`Shot ${i + 1}: ${m}`)
        else { seen.add((s as Shot).id); shots.push(normal(s as Shot)) }
      })
    }
  }
  const t = fm.data.title
  return { slug, title: typeof t === 'string' && t.trim() ? t.trim().slice(0, 120) : slug, shots, problems }
}

export const shotKey = (slug: string, id: string) => `${slug}-${id}`
export const shotFile = (slug: string, id: string) => `${shotKey(slug, id)}.png`
/** Where a shot's picture lives under src/assets/shots: its file setting, or <page>-<id>.png. */
export const shotPath = (slug: string, shot: Shot) => shot.file !== undefined ? shot.file : shotFile(slug, shot.id)

export interface Release { version: string; date: string }

/** The release a site documents: a version and the day it came out (src/data/release.json), or null when it is not valid. */
export function readRelease(o: unknown): Release | null {
  if (!isObj(o) || typeof o.version !== 'string' || !o.version.trim() || o.version.length > 40) return null
  if (typeof o.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(o.date) || isNaN(Date.parse(`${o.date}T00:00:00Z`))) return null
  return { version: o.version.trim(), date: o.date }
}

export type ShotState = 'fresh' | 'stale' | 'missing'

/** fresh: taken for this release, on or after its day. stale: older, or for another version. missing: no picture or no record. */
export function shotState(entry: unknown, release: Release | null, fileExists: boolean): ShotState {
  if (!fileExists || !isObj(entry) || typeof entry.takenAt !== 'string') return 'missing'
  if (release) {
    if (entry.release !== release.version) return 'stale'
    const t = Date.parse(entry.takenAt)
    if (!(t >= Date.parse(`${release.date}T00:00:00Z`))) return 'stale'
  }
  return 'fresh'
}

// ── what docs-status reports ─────────────────────────────────────────────────

export interface BuildRecord { status: 'ok' | 'failed'; at: number; seconds: number; commit: string; pages: number; error: string }
export interface ShotRow { id: string; state: ShotState; takenAt: string | null }
export interface ShotPage { slug: string; path: string; title: string; shots: ShotRow[]; stale: boolean }
export interface DocsStatus {
  v: 1
  mode: 'git' | 'local'; branch: string | null; commit: string | null
  build: { last: BuildRecord | null; ok: BuildRecord | null }
  site: { pages: number; builtAt: number | null }
  search: { builtAt: number | null; pages: number; version: string | null } | null
  links: { checked: number; brokenCount: number; broken: Array<{ page: string; href: string }> }
  release: Release | null
  shots: { total: number; fresh: number; pages: ShotPage[]; problems: Array<{ page: string; problem: string }> }
}

const num = (v: unknown, d = 0) => typeof v === 'number' && Number.isFinite(v) ? v : d
const str = (v: unknown, max = 300) => typeof v === 'string' ? v.slice(0, max) : ''

function record(v: unknown): BuildRecord | null {
  if (!isObj(v) || (v.status !== 'ok' && v.status !== 'failed')) return null
  return { status: v.status, at: num(v.at) * 1000, seconds: num(v.seconds), commit: str(v.commit, 40), pages: num(v.pages), error: str(v.error) }
}

/** The HPX_DOCS line of docs-status, checked field by field; null when the container's answer is not one. */
export function parseStatus(output: string): DocsStatus | null {
  const line = output.split('\n').find(l => l.startsWith('HPX_DOCS '))
  if (!line) return null
  let j: any
  try { j = JSON.parse(line.slice('HPX_DOCS '.length)) } catch { return null }
  if (!isObj(j) || j.v !== 1) return null
  const links = isObj(j.links) ? j.links : {}
  const shots = isObj(j.shots) ? j.shots : {}
  const search = isObj(j.search) ? j.search : null
  const pages: ShotPage[] = (Array.isArray(shots.pages) ? shots.pages : []).filter(isObj).slice(0, 500).map((p: any) => ({
    slug: str(p.slug, 100), path: str(p.path, 200), title: str(p.title, 120), stale: p.stale === true,
    shots: (Array.isArray(p.shots) ? p.shots : []).filter(isObj).slice(0, MAX_SHOTS).map((r: any): ShotRow => ({
      id: str(r.id, 40), state: r.state === 'fresh' || r.state === 'stale' ? r.state : 'missing', takenAt: typeof r.takenAt === 'string' ? r.takenAt.slice(0, 40) : null,
    })),
  }))
  return {
    v: 1, mode: j.mode === 'git' ? 'git' : 'local', branch: typeof j.branch === 'string' ? j.branch.slice(0, 100) : null, commit: typeof j.commit === 'string' ? j.commit.slice(0, 40) : null,
    build: { last: record(isObj(j.build) ? j.build.last : null), ok: record(isObj(j.build) ? j.build.ok : null) },
    site: { pages: num(isObj(j.site) ? j.site.pages : 0), builtAt: isObj(j.site) && typeof j.site.builtAt === 'number' ? j.site.builtAt : null },
    search: search ? { builtAt: typeof search.builtAt === 'number' ? search.builtAt : null, pages: num(search.pages), version: typeof search.version === 'string' ? search.version.slice(0, 20) : null } : null,
    links: {
      checked: num(links.checked), brokenCount: num(links.brokenCount),
      broken: (Array.isArray(links.broken) ? links.broken : []).filter(isObj).slice(0, 60).map((b: any) => ({ page: str(b.page, 200), href: str(b.href, 200) })),
    },
    release: readRelease(j.release),
    shots: {
      total: num(shots.total), fresh: num(shots.fresh), pages,
      problems: (Array.isArray(shots.problems) ? shots.problems : []).filter(isObj).slice(0, 30).map((p: any) => ({ page: str(p.page, 200), problem: str(p.problem, 300) })),
    },
  }
}

// ── what the page and the card show ──────────────────────────────────────────

export type Tone = 'good' | 'warn' | 'bad'
export interface DocsSiteView {
  id: string; name: string
  /** The public address when there is one, else the container's own. */
  url: string | null
  guest: string
  git: { project: string; branch: string; mode: 'webhook' | 'polling'; webUrl: string | null } | null
  /** False when the container could not be asked (stopped, or no node login), with the reason. */
  reachable: boolean; error: string | null
  build: { state: 'ok' | 'failed' | 'none'; at: number | null; seconds: number | null; commit: string | null; error: string | null; servingSince: number | null }
  pages: number | null
  search: { builtAt: number | null; pages: number; version: string | null } | null
  links: { checked: number; brokenCount: number; broken: Array<{ page: string; href: string }> }
  shots: { total: number; fresh: number; stalePages: ShotPage[]; okPages: number; problems: Array<{ page: string; problem: string }> }
  release: Release | null
  tone: Tone
  /** What needs a look, most important first. */
  issues: string[]
}

export function buildViewIssues(v: Pick<DocsSiteView, 'reachable' | 'error' | 'build' | 'search' | 'links' | 'shots' | 'pages'>): string[] {
  const out: string[] = []
  if (!v.reachable) return [v.error ?? 'The container could not be reached.']
  if (v.build.state === 'failed') out.push(`The last build failed${v.build.error ? `: ${v.build.error}` : ''}. The earlier site is still being served.`)
  if (v.build.state === 'none') out.push('No build has been recorded yet.')
  if (v.search === null) out.push('There is no search index: the build did not make one.')
  if (v.links.brokenCount) out.push(`${v.links.brokenCount} broken internal ${v.links.brokenCount === 1 ? 'link' : 'links'}.`)
  if (v.shots.stalePages.length) out.push(`${v.shots.stalePages.length} ${v.shots.stalePages.length === 1 ? 'page has' : 'pages have'} screenshots older than the current release.`)
  if (v.shots.problems.length) out.push(`${v.shots.problems.length} screenshot ${v.shots.problems.length === 1 ? 'list has' : 'lists have'} a problem in the page header.`)
  return out
}

/** The figures of one site's status and its place in the card and page. `status` null means the container could not answer. */
export function viewOf(site: {
  id: string; name: string; url?: string; localUrl?: string; vmid: number; node: string
  git?: { repoPath: string; branch: string; mode: 'webhook' | 'polling' }
}, status: DocsStatus | null, error: string | null, gitlabUrl: string | null): DocsSiteView {
  const last = status?.build.last ?? null, ok = status?.build.ok ?? null
  const state: DocsSiteView['build']['state'] = !last ? 'none' : last.status
  const stale = status?.shots.pages.filter(p => p.stale) ?? []
  const base = {
    id: site.id, name: site.name, url: site.url ?? site.localUrl ?? null, guest: `${site.node}:${site.vmid}`,
    git: site.git ? { project: site.git.repoPath, branch: site.git.branch, mode: site.git.mode, webUrl: gitlabUrl ? `${gitlabUrl.replace(/\/+$/, '')}/${site.git.repoPath}` : null } : null,
    reachable: !!status, error: status ? null : (error ?? 'The container could not be reached.'),
    build: { state, at: last?.at ?? null, seconds: last?.seconds ?? null, commit: last?.commit || status?.commit || null, error: last?.status === 'failed' ? last.error || null : null, servingSince: ok?.at ?? null },
    pages: status ? status.site.pages : null,
    search: status?.search ?? null,
    links: status?.links ?? { checked: 0, brokenCount: 0, broken: [] },
    shots: { total: status?.shots.total ?? 0, fresh: status?.shots.fresh ?? 0, stalePages: stale, okPages: (status?.shots.pages.length ?? 0) - stale.length, problems: status?.shots.problems ?? [] },
    release: status?.release ?? null,
  }
  const issues = buildViewIssues(base)
  const tone: Tone = !status || state === 'failed' ? 'bad' : issues.length ? 'warn' : 'good'
  return { ...base, tone, issues }
}
