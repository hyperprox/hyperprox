// =============================================================================
//  HyperProx — website updates: what is outdated on one site, and the commands that update it
//
//  WordPress is read and updated with WP-CLI as the user who owns the install, found the way the one-time sign-in
//  finds it (sites.ts WP_PRELUDE). Ghost, when it runs under ghost-cli, is read with `ghost version` and the newest
//  release on npm. A static site has nothing to update. Operating-system packages are the Updates page's job: this
//  file never touches them.
//
//  Reading changes nothing. Every name that reaches an update command was parsed here from the read, matched against
//  a strict pattern, and is single-quoted.
// =============================================================================

import { WP_PRELUDE, type SiteRecord } from '../sites'
import { shq } from '../shell'

export type Engine = 'wordpress' | 'ghost' | 'static' | 'none'
export type UpdateMode = 'minor' | 'all'

export interface PlanItem { kind: 'core' | 'plugin' | 'theme' | 'ghost'; name: string; from: string; to: string; major: boolean }
export interface SitePlan { engine: Engine; checkedAt: number; items: PlanItem[]; note?: string; problem?: string }

export function engineOf(site: Pick<SiteRecord, 'recipeId'>): Engine {
  if (site.recipeId === 'wordpress' || site.recipeId === 'adopted-wordpress') return 'wordpress'
  if (site.recipeId === 'adopted-ghost') return 'ghost'
  if (site.recipeId === 'static-site') return 'static'
  return 'none'
}

/** Why a site has nothing to read here, in words a person reads. The card adds the Updates page line itself, once. */
export function noteFor(site: Pick<SiteRecord, 'recipeId' | 'git'>): string {
  const g = site.git
  if (g) return `This site updates from GitLab: branch ${g.branch}, ${g.mode === 'webhook' ? 'published on every push' : 'checked every 5 minutes'}.`
  const e = engineOf(site)
  if (e === 'static') return 'A static site has nothing to update.'
  if (site.recipeId === 'ghost') return 'This Ghost runs from an image HyperProx pinned, so it is updated as an app on the Updates page, not here.'
  return 'HyperProx does not read updates for this kind of site.'
}

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/
const VER = /^[0-9A-Za-z.+-]{1,30}$/
const majorOf = (v: string) => v.split('.')[0]

export function readScript(engine: Engine): string {
  if (engine === 'wordpress') return [
    WP_PRELUDE,
    'echo "HPXU core $(wpc core version 2>/dev/null)"',
    'echo "HPXU coreupd"; wpc core check-update --format=json --fields=version,update_type 2>/dev/null || true; echo',
    'echo "HPXU plugins"; wpc plugin list --update=available --fields=name,version,update_version --format=json 2>/dev/null || true; echo',
    'echo "HPXU themes"; wpc theme list --update=available --fields=name,version,update_version --format=json 2>/dev/null || true; echo',
    'echo "HPXU end"',
  ].join('\n')
  if (engine === 'ghost') return [
    GHOST_PRELUDE,
    'echo "HPXU current"; gh version --no-color 2>/dev/null || true',
    'echo "HPXU latest"; npm view ghost version 2>/dev/null || true',
    'echo "HPXU end"',
  ].join('\n')
  throw new Error('Nothing to read for this site.')
}

const GHOST_PRELUDE = [
  'set -e',
  'G=$(find /var/www /opt /home -maxdepth 4 -name .ghost-cli -printf \'%h\\n\' 2>/dev/null | head -n 1)',
  '[ -n "$G" ] || { echo "no ghost-cli install was found in this container" >&2; exit 3; }',
  'U=$(stat -c %U "$G")',
  'gh() { (cd "$G" && runuser -u "$U" -- env HOME=/tmp ghost "$@"); }',
].join('\n')

function section(out: string, key: string): string {
  const m = new RegExp(`^HPXU ${key}(?: (.*))?$`, 'm').exec(out)
  if (!m) return ''
  const rest = out.slice((m.index ?? 0) + m[0].length)
  const next = /^HPXU \w+/m.exec(rest)
  return ((m[1] ?? '') + '\n' + (next ? rest.slice(0, next.index) : rest)).trim()
}
function jsonRows<T>(s: string): T[] {
  const a = s.indexOf('['), b = s.lastIndexOf(']')
  if (a < 0 || b < a) return []
  try { const j = JSON.parse(s.slice(a, b + 1)); return Array.isArray(j) ? j : [] } catch { return [] }
}

/** WP-CLI's JSON (core check-update, plugin list, theme list) as the plan. Anything malformed is left out, never guessed. */
export function parseWpPlan(out: string, now: number): SitePlan {
  const plan: SitePlan = { engine: 'wordpress', checkedAt: now, items: [] }
  if (!/^HPXU end$/m.test(out)) { plan.problem = 'The WordPress check did not finish.'; return plan }
  const core = section(out, 'core').split('\n')[0].trim()
  if (VER.test(core)) {
    for (const r of jsonRows<{ version?: string; update_type?: string }>(section(out, 'coreupd'))) {
      if (VER.test(String(r?.version))) plan.items.push({ kind: 'core', name: 'WordPress', from: core, to: String(r.version), major: r.update_type === 'major' })
    }
  }
  for (const kind of ['plugin', 'theme'] as const) {
    for (const r of jsonRows<{ name?: string; version?: string; update_version?: string }>(section(out, `${kind}s`))) {
      if (!NAME.test(String(r?.name)) || !VER.test(String(r?.update_version))) continue
      const from = VER.test(String(r.version)) ? String(r.version) : '?'
      plan.items.push({ kind, name: String(r.name), from, to: String(r.update_version), major: from !== '?' && majorOf(from) !== majorOf(String(r.update_version)) })
    }
  }
  return plan
}

function newer(a: string, b: string): boolean {
  const x = a.split('.').map(Number), y = b.split('.').map(Number)
  for (let i = 0; i < 3; i++) { if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0) }
  return false
}

export function parseGhostPlan(out: string, now: number): SitePlan {
  const plan: SitePlan = { engine: 'ghost', checkedAt: now, items: [] }
  if (!/^HPXU end$/m.test(out)) { plan.problem = 'The Ghost check did not finish.'; return plan }
  const cur = /Ghost version:\s*(\d+\.\d+\.\d+)/i.exec(section(out, 'current'))?.[1]
  const latest = /^(\d+\.\d+\.\d+)$/m.exec(section(out, 'latest'))?.[1]
  if (!cur) { plan.problem = 'ghost-cli did not report a Ghost version, so updates cannot be read.'; return plan }
  if (!latest) { plan.problem = 'The newest Ghost release could not be read (npm did not answer).'; return plan }
  if (newer(latest, cur)) plan.items.push({ kind: 'ghost', name: 'Ghost', from: cur, to: latest, major: majorOf(cur) !== majorOf(latest) })
  return plan
}

export function parsePlan(engine: Engine, out: string, now: number): SitePlan {
  return engine === 'wordpress' ? parseWpPlan(out, now) : parseGhostPlan(out, now)
}

/** What a mode takes: "minor" leaves every major jump alone (WordPress core minors carry its security fixes). */
export function pickItems(plan: SitePlan, mode: UpdateMode): PlanItem[] {
  if (mode === 'all') {
    // When core offers both a minor and a major, the newest is the one an "all" run takes.
    const core = plan.items.filter(i => i.kind === 'core')
    const best = core.length > 1 ? core.find(i => i.major) ?? core[0] : core[0]
    return plan.items.filter(i => i.kind !== 'core' || i === best)
  }
  return plan.items.filter(i => !i.major)
}

/** The update itself. Names come from the parsed plan; each is checked again and quoted. */
export function updateScript(engine: Engine, items: PlanItem[], mode: UpdateMode): string {
  for (const i of items) if (!NAME.test(i.name) && i.kind !== 'core' && i.kind !== 'ghost') throw new Error('A name in the plan is not usable.')
  if (engine === 'ghost') return [GHOST_PRELUDE, 'gh update --no-prompt --no-color', 'echo "HPXU done"'].join('\n')
  const lines = [WP_PRELUDE]
  if (items.some(i => i.kind === 'core')) lines.push(`wpc core update${mode === 'minor' ? ' --minor' : ''}`, 'wpc core update-db')
  for (const kind of ['plugin', 'theme'] as const) {
    const names = items.filter(i => i.kind === kind).map(i => shq(i.name))
    if (names.length) lines.push(`wpc ${kind} update ${names.join(' ')}`)
  }
  lines.push('echo "HPXU done"')
  return lines.join('\n')
}

/** Counts "PHP Fatal" lines in the site's own debug log and the web and PHP error logs. Read-only. */
export function fatalsScript(engine: Engine): string {
  const find = engine === 'wordpress' ? WP_PRELUDE : 'P=/nonexistent'
  return [
    find.replace('set -e', 'set +e').replace(/exit 3;/, 'P=/nonexistent; true;'),
    'cnt() { [ -r "$1" ] && grep -c "PHP Fatal" "$1" 2>/dev/null | head -n 1 || echo 0; }',
    'T=0; for f in "$P/wp-content/debug.log" /var/log/nginx/error.log /var/log/apache2/error.log /var/log/php*-fpm.log; do n=$(cnt "$f"); T=$((T + ${n:-0})); done',
    'echo "HPXF $T"',
  ].join('\n')
}
export const parseFatals = (out: string): number | null => { const m = /^HPXF (\d+)$/m.exec(out); return m ? Number(m[1]) : null }
