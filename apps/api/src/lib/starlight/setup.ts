// =============================================================================
//  HyperProx — the Docs site's first run, done for you
//
//  After the install script, the container has the project, Node, nginx and the tools, and nginx shows a holding page.
//  These steps finish it, each one read back before the next starts:
//
//    docs-scaffold  the packages are installed (npm, with the lock file kept), and the three that matter read back at
//                   exactly the versions this recipe pins;
//    docs-build     the first build, published only because it worked, and its record read back;
//    docs-search    the search index: Pagefind's entry file, its page count, its version, and the search box in the pages;
//    docs-serve     nginx, read back over the container's own loopback: the home page, the search files, a real 404,
//                   and no page or style file that points at another address;
//    docs-git       (optional, after the site is listed) the source moved into a new private GitLab project.
//
//  Every command runs in the container through the node (pct exec). If a step fails, the error says which and why; the
//  installer's own clean-up removes what the run made.
// =============================================================================

import { ASTRO_VERSION, STARLIGHT_VERSION, PAGEFIND_VERSION } from './versions'
import { DOCS_ROOT } from './scaffold'
import { BUILD_USER } from './tools'
import { parseStatus } from './docs'
import type { Shell } from '../ghost/setup'

export const STARLIGHT_SETUP_STEPS = [
  { id: 'docs-scaffold', label: 'Install the site\'s packages' },
  { id: 'docs-build',    label: 'Build the site' },
  { id: 'docs-search',   label: 'Check the search index' },
  { id: 'docs-serve',    label: 'Serve it with nginx' },
] as const

export const GIT_STEP = { id: 'docs-git', label: 'Put the source in GitLab' } as const

export interface StepRef { status: string; detail?: string }
export interface StarlightSetupDeps { sh: Shell }

const ENV = `export PATH=/usr/local/bin:$PATH ASTRO_TELEMETRY_DISABLED=1 npm_config_cache=/var/lib/site/npm-cache npm_config_update_notifier=false`
const lastLines = (out: string, n = 3) => out.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').split('\n').map(l => l.trim()).filter(Boolean).slice(-n).join(' ').slice(0, 300)

/** The packages' read-back: what is installed, as `HPX_PKG name version` lines. */
export const PACKAGES_SCRIPT = `${ENV}
cd ${DOCS_ROOT}
for p in astro @astrojs/starlight pagefind; do
  echo "HPX_PKG $p $(node -e 'try{process.stdout.write(require("./node_modules/"+process.argv[1]+"/package.json").version)}catch(e){}' "$p")"
done
[ -s package-lock.json ] && echo HPX_LOCK ok`

export function parsePackages(out: string): { versions: Record<string, string>; lock: boolean } {
  const versions: Record<string, string> = {}
  for (const l of out.split('\n')) { const m = /^HPX_PKG (\S+) (\S*)$/.exec(l.trim()); if (m) versions[m[1]] = m[2] }
  return { versions, lock: /^HPX_LOCK ok$/m.test(out) }
}

/** What the read-back of the packages must show: the three pinned versions, and the lock file that keeps them. */
export function packageProblem(p: { versions: Record<string, string>; lock: boolean }): string | null {
  for (const [name, want] of [['astro', ASTRO_VERSION], ['@astrojs/starlight', STARLIGHT_VERSION], ['pagefind', PAGEFIND_VERSION]] as const) {
    const got = p.versions[name]
    if (got !== want) return `${name} read back as ${got || 'not installed'}, not the ${want} this site is pinned to.`
  }
  return p.lock ? null : 'npm wrote no lock file, so a rebuild could not repeat this build.'
}

/** The nginx read-back, as `HPX_GET label code` lines and the checks on the pages themselves. */
export const SERVE_SCRIPT = `set +e
get() { curl -s -o /tmp/hpx-body -w '%{http_code} %{content_type}' --max-time 15 "http://127.0.0.1$1"; }
home=$(get /); echo "HPX_GET home $home"
grep -q 'name="generator" content="Starlight' /tmp/hpx-body && echo HPX_HOME starlight
grep -q '<site-search' /tmp/hpx-body && echo HPX_HOME search-box
echo "HPX_GET pagefind $(get /pagefind/pagefind.js)"
echo "HPX_GET missing $(get /no-such-page-hpx/)"
rm -f /tmp/hpx-body
ext=$(grep -rEl --include='*.html' '<(link|script)[^>]*(href|src)="(https?:)?//' /var/www/site 2>/dev/null | grep -v '/pagefind/' | head -3 | tr '\\n' ' ')
css=$(grep -rEl --include='*.css' 'url\\((https?:)?//' /var/www/site 2>/dev/null | head -3 | tr '\\n' ' ')
echo "HPX_EXTERNAL $ext$css"`

export interface ServeRead { home: number | null; pagefind: number | null; pagefindType: string; missing: number | null; starlight: boolean; searchBox: boolean; external: string }
export function parseServe(out: string): ServeRead {
  const get = (label: string) => { const m = new RegExp(`^HPX_GET ${label} (\\d{3}) ?(\\S*)`, 'm').exec(out); return m ? { code: Number(m[1]), type: m[2] ?? '' } : null }
  return {
    home: get('home')?.code ?? null, pagefind: get('pagefind')?.code ?? null, pagefindType: get('pagefind')?.type ?? '', missing: get('missing')?.code ?? null,
    starlight: /^HPX_HOME starlight$/m.test(out), searchBox: /^HPX_HOME search-box$/m.test(out), external: (/^HPX_EXTERNAL (.*)$/m.exec(out)?.[1] ?? '').trim(),
  }
}

export function serveProblem(r: ServeRead): string | null {
  if (r.home !== 200) return `Through nginx the home page answered ${r.home ?? 'nothing'}, not 200.`
  if (!r.starlight) return 'The home page answered, but it is not a page this site\'s generator made (its generator tag is missing).'
  if (r.pagefind !== 200 || !/javascript/.test(r.pagefindType)) return `The search script answered ${r.pagefind ?? 'nothing'}${r.pagefindType ? ` as ${r.pagefindType}` : ''}, not 200 as JavaScript.`
  if (!r.searchBox) return 'The home page has no search box.'
  if (r.missing !== 404) return `A page that does not exist answered ${r.missing ?? 'nothing'}, not 404.`
  if (r.external) return `These files load something from another address, which a visitor would then be asked for: ${r.external}`
  return null
}

const secs = (n: number) => `${n} second${n === 1 ? '' : 's'}`

export async function runStarlightSetup(step: (id: string) => StepRef, d: StarlightSetupDeps): Promise<void> {
  // 1. The packages.
  let s = step('docs-scaffold')
  // As the build account: the install fetches code the project chose, and it must not run as root.
  const inst = await d.sh(`set -eo pipefail\ncd ${DOCS_ROOT}\nrunuser -u ${BUILD_USER} -- env -i PATH=/usr/local/bin:/usr/bin:/bin HOME=/var/lib/${BUILD_USER} npm_config_cache=/var/lib/${BUILD_USER}/npm-cache ASTRO_TELEMETRY_DISABLED=1 npm_config_update_notifier=false npm install --ignore-scripts --no-audit --no-fund 2>&1 | tail -n 15`, 15 * 60_000).catch(() => null)
  if (!inst || inst.code !== 0) throw new Error(`npm could not install the site's packages${inst ? `: ${lastLines(inst.output)}` : ' (the container did not answer)'}.`)
  const pk = parsePackages((await d.sh(PACKAGES_SCRIPT, 60_000).catch(() => null))?.output ?? '')
  const pkProblem = packageProblem(pk)
  if (pkProblem) throw new Error(pkProblem)
  s.status = 'done'; s.detail = `Astro ${ASTRO_VERSION}, Starlight ${STARLIGHT_VERSION} and Pagefind ${PAGEFIND_VERSION}, with a lock file`

  // 2. The first build, and its record.
  s = step('docs-build')
  const built = await d.sh(`${ENV}\n/usr/local/bin/docs-build local`, 20 * 60_000).catch(() => null)
  if (!built) throw new Error('The container did not answer while the site was being built.')
  const ok = /^HPX_OK (\d+) (\d+)/m.exec(built.output)
  if (built.code !== 0 || !ok) throw new Error(/^HPX_ERROR (.*)$/m.exec(built.output)?.[1] ?? `The build failed: ${lastLines(built.output)}`)
  const status = parseStatus((await d.sh('/usr/local/bin/docs-status', 120_000).catch(() => null))?.output ?? '')
  if (!status || status.build.last?.status !== 'ok') throw new Error('The build finished, but its record did not read back as a good build.')
  if (status.site.pages < 2) throw new Error(`The build made ${status.site.pages} page${status.site.pages === 1 ? '' : 's'}, not the starter's two.`)
  s.status = 'done'; s.detail = `${status.site.pages} pages built in ${secs(Number(ok[2]))}, published`

  // 3. Search.
  s = step('docs-search')
  if (!status.search) throw new Error('The build made no search index (Pagefind\'s entry file is missing).')
  if (status.search.version !== PAGEFIND_VERSION) throw new Error(`The search index was built by Pagefind ${status.search.version ?? 'of an unknown version'}, not ${PAGEFIND_VERSION}.`)
  if (status.search.pages < 1) throw new Error('The search index holds no pages.')
  s.status = 'done'; s.detail = `Pagefind ${status.search.version}: ${status.search.pages} pages indexed, served from the site itself`

  // 4. nginx, read back as a visitor reaches it.
  s = step('docs-serve')
  const served = await d.sh(SERVE_SCRIPT, 120_000).catch(() => null)
  if (!served) throw new Error('The container did not answer while nginx was read back.')
  const sp = serveProblem(parseServe(served.output))
  if (sp) throw new Error(sp)
  s.status = 'done'; s.detail = 'the home page, the search script and a real 404 answer; nothing is loaded from another address'
}
