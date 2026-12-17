// =============================================================================
//  HyperProx — the Docs plug-in's service: read each docs site, rebuild it, take its screenshots again
//
//  Every Docs site is a Sites entry made from the Docs site (Starlight) recipe. What a site is doing is read from inside its
//  container with `docs-status` (lib/starlight/tools.ts), over the same node login the other site tools use; nothing is read
//  from, or written to, anything else.
//
//  Rebuild: a site served from GitLab goes through the deploy engine (lib/static-git.ts: pull, build in the container, switch
//  only when the build worked); one that is not builds /opt/docs/site and publishes only a good build.
//
//  Re-take screenshots: a headless browser in the container visits the addresses the pages list (docs/docs-site.md) and saves
//  new pictures. A site served from GitLab then gets them as a commit on its own branch, made with a write token that exists
//  only for the push: created through GitLab's API, used once, removed in a `finally`. The push starts the webhook (or the
//  next poll), and HyperProx also asks for the deploy at once. A site not in GitLab folds the pictures into its project and builds.
//  Both paths audit before they act.
// =============================================================================

import type { SiteRecord } from '../sites'
import type { GitlabClient } from '../gitlab/service'
import { shq, BUILD_TIMEOUT_MS, type StaticGit } from '../static-git'
import { parseStatus, viewOf, type DocsSiteView, type DocsStatus } from './docs'
import { STARLIGHT_RECIPE_ID } from './recipe'
import { DOCS_ROOT } from './scaffold'

export class DocsRefusal extends Error {
  constructor(public status: number, public code: string, message: string) { super(message) }
}

export interface DocsDeps {
  sites(): Promise<SiteRecord[]>
  /** Run a script in the site's container; output capped at maxBytes (an over-long answer is code -2). */
  run(site: SiteRecord, script: string, maxBytes: number, timeoutMs?: number): Promise<{ code: number | null; output: string }>
  staticGit(): Promise<StaticGit>
  gitlab(): Promise<{ client: GitlabClient; url: string } | null>
  audit(action: string, resource: string, details: Record<string, unknown>): Promise<void>
  now(): number
}

export interface DocsOverview { sites: DocsSiteView[]; gitlab: boolean; readAt: number }

const STATUS_BYTES = 256 * 1024
/** A read of every site is kept this long, so a page and a card opened together ask each container once. */
export const READ_TTL_MS = 15_000

export const isDocsSite = (s: Pick<SiteRecord, 'recipeId'>) => s.recipeId === STARLIGHT_RECIPE_ID

const lastLines = (out: string, n = 2) => out.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').split('\n').map(l => l.trim()).filter(Boolean).slice(-n).join(' ').slice(0, 240)
const shotLines = (out: string) => out.split('\n').map(l => /^HPX_SHOT (ok|fail|skip) (\S+)(?: (.*))?$/.exec(l.trim())).filter((m): m is RegExpExecArray => !!m).map(m => ({ result: m[1] as 'ok' | 'fail' | 'skip', key: m[2], why: m[3] ?? '' }))

export class DocsService {
  private cache: { at: number; value: DocsOverview } | null = null
  constructor(private d: DocsDeps) {}

  private async site(id: string): Promise<SiteRecord> {
    const s = (await this.d.sites()).find(x => x.id === id)
    if (!s || !isDocsSite(s)) throw new DocsRefusal(404, 'no_site', 'That is not one of your docs sites.')
    return s
  }

  private async readOne(site: SiteRecord): Promise<{ status: DocsStatus | null; error: string | null }> {
    try {
      const r = await this.d.run(site, '/usr/local/bin/docs-status', STATUS_BYTES, 90_000)
      if (r.code === -2) return { status: null, error: 'The container sent far more than a status should be, so the read was stopped.' }
      const status = parseStatus(r.output)
      if (status) return { status, error: null }
      return { status: null, error: /not found|No such file/i.test(r.output) ? 'The docs tools are missing from this container (docs-status). The site may have been changed by hand.' : `The container answered, but not with a status: ${lastLines(r.output) || `exit code ${r.code}`}` }
    } catch (e: any) {
      return { status: null, error: String(e?.message ?? e).replace(/[^\x20-\x7e]/g, ' ').trim().slice(0, 240) || 'The container could not be reached.' }
    }
  }

  /** Every docs site, read one at a time (a container's tools walk its pages). */
  async overview(fresh = false): Promise<DocsOverview> {
    if (!fresh && this.cache && this.d.now() - this.cache.at < READ_TTL_MS) return this.cache.value
    const sites = (await this.d.sites()).filter(isDocsSite)
    const gl = sites.some(s => s.git) ? await this.d.gitlab().catch(() => null) : null
    const views: DocsSiteView[] = []
    for (const s of sites) {
      const r = await this.readOne(s)
      views.push(viewOf(s, r.status, r.error, gl?.url ?? null))
    }
    const value = { sites: views, gitlab: !!gl || !!(await this.d.gitlab().catch(() => null)), readAt: this.d.now() }
    this.cache = { at: this.d.now(), value }
    return value
  }

  private forget() { this.cache = null }

  /** The address "Open site" and "Open in GitLab" go to, from what HyperProx has on record. Audited. */
  async open(siteId: string, target: unknown, who: string): Promise<{ url: string }> {
    const site = await this.site(siteId)
    if (target !== 'site' && target !== 'gitlab') throw new DocsRefusal(400, 'bad_target', 'Open the site or its GitLab project.')
    let url: string | null
    if (target === 'site') url = site.url ?? site.localUrl ?? null
    else {
      if (!site.git) throw new DocsRefusal(409, 'not_git', 'This site is not kept in GitLab yet.')
      const c = await this.d.gitlab().catch(() => null)
      if (!c) throw new DocsRefusal(409, 'not_connected', 'GitLab is not connected, so its address is not known.')
      url = `${c.url.replace(/\/+$/, '')}/${site.git.repoPath}`
    }
    if (!url || !/^https?:\/\//.test(url)) throw new DocsRefusal(409, 'no_address', 'This site has no address to open.')
    await this.d.audit('docs.open', `site:${site.id}`, { by: who, target })
    return { url }
  }

  /** Build the site again. A failed build keeps the old site serving, on either path. */
  async rebuild(siteId: string, who: string): Promise<{ message: string; pages: number | null }> {
    const site = await this.site(siteId)
    await this.d.audit('docs.rebuild', `site:${site.id}`, { by: who, via: site.git ? 'gitlab' : 'local' })
    try {
      if (site.git) {
        const r = await (await this.d.staticGit()).deploy(site.id, 'manual', who)
        if (!r.ok) throw new DocsRefusal(502, 'build_failed', r.error ?? 'The build failed. The earlier site is still being served.')
      } else {
        const r = await this.d.run(site, '/usr/local/bin/docs-build local', 64 * 1024, BUILD_TIMEOUT_MS)
        if (r.output.includes('HPX_BUSY')) throw new DocsRefusal(409, 'busy', 'A build is already running. Try again in a minute.')
        if (r.code !== 0 || !/^HPX_OK /m.test(r.output)) throw new DocsRefusal(502, 'build_failed', /^HPX_ERROR (.*)$/m.exec(r.output)?.[1] ?? `The build failed: ${lastLines(r.output)}`)
      }
    } finally { this.forget() }
    const read = await this.readOne(site)
    const pages = read.status?.site.pages ?? null
    return { message: `${site.name} was built again${pages !== null ? `: ${pages} pages` : ''}.`, pages }
  }

  /** Take the pages' screenshots again, and put them into the site (a commit, when it is kept in GitLab). */
  async retake(siteId: string, page: unknown, who: string): Promise<{ message: string; ok: number; failed: Array<{ key: string; why: string }> }> {
    const site = await this.site(siteId)
    const only = page === undefined || page === null || page === '' ? '' : typeof page === 'string' && /^[a-z0-9][a-z0-9-]{0,99}$/.test(page) ? page : null
    if (only === null) throw new DocsRefusal(400, 'bad_page', 'Name a page as it is in the list (lower-case letters, digits and dashes), or none for every page.')
    await this.d.audit('docs.shots.retake', `site:${site.id}`, { by: who, page: only || 'all', via: site.git ? 'gitlab' : 'local' })
    try {
      // 1. The pictures, in the container. The first time, the browser is installed too.
      const cap = await this.d.run(site, `/usr/local/bin/docs-shots capture ${shq(only)}`, 256 * 1024, 25 * 60_000)
      const rows = shotLines(cap.output)
      const ok = rows.filter(r => r.result === 'ok').length
      const failed = rows.filter(r => r.result === 'fail').map(r => ({ key: r.key, why: r.why }))
      if (cap.code !== 0 || !ok) {
        const reason = /^HPX_ERROR (.*)$/m.exec(cap.output)?.[1] ?? failed[0]?.why ?? lastLines(cap.output)
        throw new DocsRefusal(502, 'capture_failed', `No screenshot could be taken: ${String(reason || 'the container gave no reason').replace(/[.\s]+$/, '')}. Nothing was changed.`)
      }
      // 2. Into the site.
      if (site.git) await this.commit(site, who)
      else {
        const r = await this.d.run(site, `set -e\n/usr/local/bin/docs-shots merge ${shq(DOCS_ROOT)}\n/usr/local/bin/docs-build local`, 64 * 1024, BUILD_TIMEOUT_MS)
        if (r.code !== 0) throw new DocsRefusal(502, 'build_failed', `The screenshots were taken, but the site could not be built with them: ${/^HPX_ERROR (.*)$/m.exec(r.output)?.[1] ?? lastLines(r.output)} The earlier site is still being served.`)
      }
      const note = failed.length ? ` ${failed.length} could not be taken (${failed.slice(0, 3).map(f => f.key).join(', ')}${failed.length > 3 ? ', …' : ''}); the old picture stays for ${failed.length === 1 ? 'it' : 'them'}.` : ''
      return { message: `${ok} screenshot${ok === 1 ? '' : 's'} taken again${site.git ? ' and committed; the site is building from them' : ' and the site rebuilt'}.${note}`, ok, failed }
    } finally { this.forget() }
  }

  /** Commit the last capture to the site's branch with a write token that lives only for the push. */
  private async commit(site: SiteRecord, who: string): Promise<void> {
    const g = site.git!
    const c = await this.d.gitlab()
    if (!c) throw new DocsRefusal(409, 'not_connected', 'GitLab is not connected, so the new pictures cannot be committed. They were taken but not saved.')
    const name = `hyperprox-screenshots-${site.id}`.slice(0, 100)
    const added = await c.client.post(`/api/v4/projects/${g.projectId}/deploy_tokens`, { name, username: name.slice(0, 60), scopes: ['read_repository', 'write_repository'] })
      .catch((e: any) => { throw new DocsRefusal(502, 'gitlab_refused', `GitLab would not make a write token for the push (${String(e?.message ?? e).slice(0, 120)}). The pictures were taken but not saved.`) })
    const tokenId = Number(added?.id), token = String(added?.token ?? ''), user = String(added?.username ?? '')
    if (!tokenId) throw new DocsRefusal(502, 'gitlab_refused', 'GitLab did not return a write token. The pictures were taken but not saved.')
    let pushed: { code: number | null; output: string }
    try {
      if (!/^[A-Za-z0-9._-]{1,100}$/.test(user) || !token || /[\s'"]/.test(token)) throw new DocsRefusal(502, 'gitlab_refused', 'GitLab returned a write token this feature cannot use. The pictures were taken but not saved.')
      pushed = await this.d.run(site, `set -e
umask 077
W=$(mktemp -d); trap 'rm -rf "$W"' EXIT
cat > "$W/tok" <<'HPXKEY'
${token}
HPXKEY
cat > "$W/ask" <<'HPXASK'
#!/bin/sh
case "$1" in Username*) printf '%s' '${user}' ;; *) cat "$(dirname "$0")/tok" ;; esac
HPXASK
chmod 600 "$W/tok"; chmod 700 "$W/ask"
export GIT_TERMINAL_PROMPT=0 GIT_ASKPASS="$W/ask"
git clone -q --depth 1 -b ${shq(g.branch)} ${shq(g.sshUrl)} "$W/repo"
/usr/local/bin/docs-shots merge "$W/repo${g.dir ? `/${g.dir}` : ''}"
cd "$W/repo"
git -c user.name=HyperProx -c user.email=hyperprox@localhost add -A
if git diff --cached --quiet; then echo HPX_NOCHANGE; exit 0; fi
git -c user.name=HyperProx -c user.email=hyperprox@localhost commit -q -m "Re-take screenshots, by HyperProx"
git push -q origin HEAD:refs/heads/${g.branch}
echo "HPX_PUSHED $(git rev-parse --short HEAD)"`, 64 * 1024, 10 * 60_000)
    } finally { await c.client.del(`/api/v4/projects/${g.projectId}/deploy_tokens/${tokenId}`).catch(() => {}) }
    if (pushed.code !== 0 || !/^HPX_(PUSHED|NOCHANGE)/m.test(pushed.output)) {
      throw new DocsRefusal(502, 'push_failed', `The pictures were taken, but the commit to GitLab failed: ${lastLines(pushed.output)} The write token was removed.`)
    }
    await this.d.audit('docs.shots.commit', `site:${site.id}`, { by: who, branch: g.branch, pushed: /HPX_PUSHED/.test(pushed.output) })
    // Do not wait for the webhook or the next poll: build now. A deploy already running (the webhook was quicker) is fine.
    const r = await (await this.d.staticGit()).deploy(site.id, 'manual', who)
    if (!r.ok && !/already running/.test(r.error ?? '')) throw new DocsRefusal(502, 'build_failed', `The pictures are committed, but the site could not be built with them: ${r.error ?? 'the build failed'} The earlier site is still being served.`)
  }
}

let svc: DocsService | null = null
export function docsService(): DocsService {
  if (svc) return svc
  const lazy = <T>(f: () => Promise<T>) => f
  svc = new DocsService({
    sites: lazy(async () => (await import('../sites')).listSites()),
    run: (site, script, maxBytes, timeoutMs) => import('../site-metrics/collector').then(m => m.realCollectorDeps().run(site, script, maxBytes, timeoutMs)),
    staticGit: async () => {
      const { StaticGit } = await import('../static-git')
      return new StaticGit((await import('../static-git-deps')).realStaticGitDeps())
    },
    gitlab: async () => {
      const c = await (await import('../gitlab/client')).realConnection()
      return c ? { client: c.client, url: c.url } : null
    },
    audit: (a, r, details) => import('../audit').then(m => m.auditCredentialUse(a, r, details)),
    now: Date.now,
  })
  return svc
}
export function setDocsService(s: DocsService | null): void { svc = s }
