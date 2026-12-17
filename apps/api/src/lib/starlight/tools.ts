// =============================================================================
//  HyperProx — the small tools the Docs site installs in its container
//
//    docs-build   build | local   the build (npm, then the site generator); `local` also publishes it when the site is not
//                                 served from GitLab, and records the attempt like site-deploy does
//    docs-status                  one JSON line: last build, pages, search index, broken links, screenshot ages
//    docs-shots   capture | merge | ensure   take the screenshots a page lists, and fold them into a project
//
//  They live in /usr/local/bin and /usr/local/lib/docs-tools. The two Node tools read page headers with the `yaml`
//  package (installed beside them) through the shared library below, which is also what the API runs in its tests:
//  lib/starlight/docs.ts holds the same checks in TypeScript, and test/docs-site.test.ts proves the two agree.
//
//  None of these scripts use ${...} (they are template literals) or a back tick.
// =============================================================================

import { YAML_VERSION, PUPPETEER_VERSION } from './versions'

export const TOOLS_DIR = '/usr/local/lib/docs-tools'
export const SHOTS_TOOLS_DIR = '/opt/docs-shots'
/** Where a capture leaves its pictures until they are put into the project. */
export const SHOTS_OUT = '/var/lib/docs/shots-out'
export const STATE_DIR = '/var/lib/site'

/**
 * The shared library as one factory, so the container runs it as a file and the tests run the very same text. `YAML`
 * is the yaml package. Plain ES5-style code: nothing here needs a transpiler.
 */
export const DOCS_LIB_FACTORY = String.raw`function makeDocsLib(YAML) {
  var SHOT_ID = /^[a-z0-9][a-z0-9-]{0,39}$/
  var SHOT_KEYS = ['id', 'url', 'file', 'selector', 'crop', 'clip', 'click', 'mark', 'viewport', 'wait']
  var MAX_SHOTS = 20
  var MAX_CLICKS = 5
  var FILE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*(\/[A-Za-z0-9][A-Za-z0-9._-]*)*\.(png|jpe?g|webp)$/i
  function isInt(v, min, max) { return typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max }
  function isObj(v) { return v !== null && typeof v === 'object' && !Array.isArray(v) }
  function badSelector(v) { return typeof v !== 'string' || !v.trim() || v.length > 200 || /[\u0000-\u001f\u007f]/.test(v) }

  /** A crop box as { x, y, width, height }, from [x, y, width, height] or the older { x, y, width, height }; null when it is neither. */
  function boxOf(v) {
    var b = null
    if (Array.isArray(v) && v.length === 4) b = { x: v[0], y: v[1], width: v[2], height: v[3] }
    else if (isObj(v) && Object.keys(v).every(function (k) { return ['x', 'y', 'width', 'height'].indexOf(k) >= 0 })) b = { x: v.x, y: v.y, width: v.width, height: v.height }
    if (!b || !isInt(b.x, 0, 10000) || !isInt(b.y, 0, 10000) || !isInt(b.width, 1, 4000) || !isInt(b.height, 1, 4000)) return null
    return b
  }
  /** The selectors a click setting names: one, or a list of up to five; null when it is neither. */
  function clicksOf(v) {
    var l = typeof v === 'string' ? [v] : v
    if (!Array.isArray(l) || !l.length || l.length > MAX_CLICKS || l.some(badSelector)) return null
    return l.slice()
  }

  /** The problems with one shot, in plain words; none means it can be taken. */
  function shotProblems(s) {
    var out = []
    if (!isObj(s)) return ['A shot is a list of settings: id, url and so on.']
    Object.keys(s).forEach(function (k) { if (SHOT_KEYS.indexOf(k) < 0) out.push('"' + k + '" is not a shot setting.') })
    if (typeof s.id !== 'string' || !SHOT_ID.test(s.id)) out.push('id is lower-case letters, digits and dashes, up to 40 characters.')
    if (typeof s.url !== 'string' || s.url.length > 500 || /[\s\\]/.test(s.url)) out.push('url is an http or https address, or a path that starts with a slash, with no spaces, up to 500 characters.')
    else if (s.url.charAt(0) === '/') {
      if (s.url.charAt(1) === '/') out.push('url is an http or https address, or a path that starts with one slash.')
    } else {
      var u = null
      try { u = new URL(s.url) } catch (e) { out.push('url is not a web address.') }
      if (u) {
        if (u.protocol !== 'http:' && u.protocol !== 'https:') out.push('url must start with http:// or https://, or be a path that starts with a slash.')
        if (u.username || u.password) out.push('url must not hold a user name or password.')
      }
    }
    if (s.file !== undefined && (typeof s.file !== 'string' || s.file.length > 100 || !FILE_RE.test(s.file))) out.push('file is a name inside src/assets/shots, with no ".." and no leading slash, ending in .png, .jpg or .webp.')
    if (s.selector !== undefined && badSelector(s.selector)) out.push('selector is one CSS selector, up to 200 characters.')
    if (s.wait !== undefined && badSelector(s.wait)) out.push('wait is one CSS selector, up to 200 characters.')
    if (s.mark !== undefined && badSelector(s.mark)) out.push('mark is one CSS selector, up to 200 characters.')
    if (s.click !== undefined && !clicksOf(s.click)) out.push('click is one CSS selector, or a list of up to ' + MAX_CLICKS + ', each up to 200 characters.')
    if (s.crop !== undefined && s.clip !== undefined) out.push('use either crop or clip, not both (clip is the older name for crop).')
    var boxes = [['crop', s.crop], ['clip', s.clip]]
    boxes.forEach(function (p) {
      if (p[1] !== undefined && !boxOf(p[1])) out.push(p[0] + ' is x, y, width, height as whole numbers: [x, y, width, height]. x and y are 0 to 10000, width and height 1 to 4000.')
    })
    if (s.selector !== undefined && (s.crop !== undefined || s.clip !== undefined)) out.push('use either selector or crop, not both.')
    if (s.viewport !== undefined) {
      var v = s.viewport
      if (!isObj(v) || Object.keys(v).some(function (k) { return k !== 'width' && k !== 'height' }) || !isInt(v.width, 320, 3840) || !isInt(v.height, 240, 2160)) {
        out.push('viewport is whole numbers width (320 to 3840) and height (240 to 2160).')
      }
    }
    return out
  }

  /** The header of a Markdown file: its data, or why it could not be read. */
  function frontMatter(text) {
    var m = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(String(text))
    if (!m) return { data: {}, error: null }
    try {
      var d = YAML.parse(m[1])
      return { data: isObj(d) ? d : {}, error: null }
    } catch (e) { return { data: {}, error: 'The page header is not valid YAML.' } }
  }

  /** The page's name in file names: its path under src/content/docs, without the extension, slashes as dashes. index is the home page. */
  function pageSlug(rel) {
    var p = String(rel).replace(/\\/g, '/').replace(/\.(mdx|md|markdown)$/i, '').replace(/(^|\/)index$/, '')
    var s = p.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
    return s || 'index'
  }

  function normal(s) {
    var o = { id: s.id, url: s.url }
    if (s.file !== undefined) o.file = s.file
    if (s.selector !== undefined) o.selector = s.selector
    var box = boxOf(s.crop !== undefined ? s.crop : s.clip)
    if (box) o.crop = box
    if (s.click !== undefined) o.click = clicksOf(s.click)
    if (s.mark !== undefined) o.mark = s.mark
    if (s.viewport !== undefined) o.viewport = { width: s.viewport.width, height: s.viewport.height }
    if (s.wait !== undefined) o.wait = s.wait
    return o
  }

  /** Which hosts the screenshot browser may visit, from src/data/release.json: the host of "base", and the hosts in "shotHosts". */
  function shotPolicy(rel) {
    var out = { base: '', baseHost: '', hosts: [], explicit: [] }
    if (!isObj(rel)) return out
    if (typeof rel.base === 'string' && rel.base.length <= 300 && /^https?:\/\/[^\s@\\]+$/i.test(rel.base)) {
      try {
        var u = new URL(rel.base)
        out.base = u.origin + u.pathname.replace(/\/+$/, '')
        out.baseHost = u.hostname.toLowerCase().replace(/^\[|\]$/g, '')
      } catch (e) { /* not an address: no base */ }
    }
    var l = Array.isArray(rel.shotHosts) ? rel.shotHosts : []
    l.slice(0, 20).forEach(function (h) {
      if (typeof h !== 'string') return
      var x = h.trim().toLowerCase()
      if (x && x.length <= 253 && /^[a-z0-9.:-]+$/.test(x) && out.explicit.indexOf(x) < 0) out.explicit.push(x)
    })
    out.hosts = out.explicit.slice()
    if (out.baseHost && out.hosts.indexOf(out.baseHost) < 0) out.hosts.unshift(out.baseHost)
    return out
  }
  function hostOf(url) { try { return new URL(url).hostname.toLowerCase().replace(/^\[|\]$/g, '') } catch (e) { return '' } }
  /** The reason a shot's address is not allowed, or ''. A path goes to the base; a full address must be on a host the site names. */
  function shotHostProblem(url, policy) {
    if (!policy || typeof url !== 'string') return ''
    if (url.charAt(0) === '/') return policy.base ? '' : 'url is a path, and src/data/release.json has no "base" address to put it on.'
    var h = hostOf(url)
    if (!h || policy.hosts.indexOf(h) < 0) return 'url goes to ' + (h || 'an unknown host') + ', which src/data/release.json does not name as "base" or list in "shotHosts".'
    return ''
  }
  /** True for an address that is not a public one: this machine, a private network, link-local (cloud metadata), multicast; anything unreadable counts. */
  function isPrivateAddress(ip) {
    ip = String(ip).toLowerCase().replace(/^\[|\]$/g, '')
    var mapped = /^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(ip)
    if (mapped) return isPrivateAddress(mapped[1])
    var hexm = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(ip)
    if (hexm) { var a = parseInt(hexm[1], 16), b = parseInt(hexm[2], 16); return isPrivateAddress([a >> 8, a & 255, b >> 8, b & 255].join('.')) }
    var m4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip)
    if (m4) {
      var o = m4.slice(1).map(Number)
      if (o.some(function (n) { return n > 255 })) return true
      return o[0] === 0 || o[0] === 10 || o[0] === 127 || (o[0] === 169 && o[1] === 254) || (o[0] === 172 && o[1] >= 16 && o[1] <= 31) ||
        (o[0] === 192 && o[1] === 168) || (o[0] === 100 && o[1] >= 64 && o[1] <= 127) || (o[0] === 192 && o[1] === 0 && o[2] === 0) || o[0] >= 224
    }
    if (ip.indexOf(':') >= 0 && /^[0-9a-f:]+$/.test(ip)) return ip === '::' || ip === '::1' || /^f[cd]/.test(ip) || /^fe[89ab]/.test(ip) || /^ff/.test(ip)
    return true
  }

  /** What one page lists: its slug, title, valid shots, and the problems with the rest. */
  function pageShots(text, rel, policy) {
    var fm = frontMatter(text), slug = pageSlug(rel), problems = [], shots = [], seen = {}
    if (fm.error) problems.push(fm.error)
    var raw = fm.data.shots
    if (raw !== undefined) {
      if (!Array.isArray(raw)) problems.push('shots must be a list.')
      else {
        if (raw.length > MAX_SHOTS) problems.push('A page can list up to ' + MAX_SHOTS + ' shots.')
        raw.slice(0, MAX_SHOTS).forEach(function (s, i) {
          var p = shotProblems(s)
          if (!p.length) { var hp = shotHostProblem(s.url, policy); if (hp) p.push(hp) }
          if (!p.length && seen[s.id]) p.push('id "' + s.id + '" is used twice on this page.')
          if (p.length) p.forEach(function (m) { problems.push('Shot ' + (i + 1) + ': ' + m) })
          else { seen[s.id] = 1; shots.push(normal(s)) }
        })
      }
    }
    var title = typeof fm.data.title === 'string' && fm.data.title.trim() ? fm.data.title.trim().slice(0, 120) : slug
    return { slug: slug, title: title, shots: shots, problems: problems }
  }

  function shotKey(slug, id) { return slug + '-' + id }
  function shotFile(slug, id) { return shotKey(slug, id) + '.png' }
  /** Where a shot's picture lives under src/assets/shots: its file setting, or <page>-<id>.png. */
  function shotPath(slug, shot) { return shot.file !== undefined ? shot.file : shotFile(slug, shot.id) }

  /** The release a site documents: a version and the day it came out (src/data/release.json), or null when it is not valid. */
  function readRelease(o) {
    if (!isObj(o) || typeof o.version !== 'string' || !o.version.trim() || o.version.length > 40) return null
    if (typeof o.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(o.date) || isNaN(Date.parse(o.date + 'T00:00:00Z'))) return null
    return { version: o.version.trim(), date: o.date }
  }

  /** fresh: taken for this release, on or after its day. stale: older, or for another version. missing: no picture or no record. */
  function shotState(entry, release, fileExists) {
    if (!fileExists || !isObj(entry) || typeof entry.takenAt !== 'string') return 'missing'
    if (release) {
      if (entry.release !== release.version) return 'stale'
      var t = Date.parse(entry.takenAt)
      if (!(t >= Date.parse(release.date + 'T00:00:00Z'))) return 'stale'
    }
    return 'fresh'
  }

  return { shotProblems: shotProblems, frontMatter: frontMatter, pageSlug: pageSlug, pageShots: pageShots, shotKey: shotKey, shotFile: shotFile, shotPath: shotPath, boxOf: boxOf, shotPolicy: shotPolicy, shotHostProblem: shotHostProblem, isPrivateAddress: isPrivateAddress, hostOf: hostOf, readRelease: readRelease, shotState: shotState }
}
`

/** /usr/local/lib/docs-tools/lib.mjs */
export const DOCS_LIB_MJS = `import YAML from 'yaml'
${DOCS_LIB_FACTORY}
export const lib = makeDocsLib(YAML)
`

/** /usr/local/lib/docs-tools/status.mjs: prints HPX_DOCS and one line of JSON. */
export const DOCS_STATUS_MJS = String.raw`import fs from 'node:fs'
import path from 'node:path'
import { lib } from './lib.mjs'

const WEB_ROOT = process.env.WEB_ROOT || '/var/www/site'
const STATE = '/var/lib/site'
const git = !!process.env.GIT_BRANCH
const SRC = git ? path.join(STATE, 'src', process.env.GIT_DIR_SERVED || '') : '/opt/docs/site'
const MAX_FILES = 3000, MAX_BYTES = 2 * 1024 * 1024, MAX_BROKEN = 60

// A header, record or page the repository holds is read only when it is a plain file there, never a link to something else on this machine.
function readJson(p) { try { if (!fs.lstatSync(p).isFile()) return null; return JSON.parse(fs.readFileSync(p, 'utf8')) } catch (e) { return null } }
function mtime(p) { try { return Math.floor(fs.statSync(p).mtimeMs) } catch (e) { return null } }
function exists(p) { try { fs.statSync(p); return true } catch (e) { return false } }
function walk(dir, ext, out, skip) {
  var ents = []
  try { ents = fs.readdirSync(dir, { withFileTypes: true }) } catch (e) { return }
  for (var i = 0; i < ents.length && out.length < MAX_FILES; i++) {
    var e = ents[i], p = path.join(dir, e.name)
    if (e.isDirectory()) { if (!skip.includes(e.name) && e.name !== 'node_modules' && e.name[0] !== '.') walk(p, ext, out, skip) }
    else if (e.isFile() && ext.some(function (x) { return e.name.endsWith(x) })) out.push(p)
  }
}

var root = null
try { root = fs.realpathSync(WEB_ROOT) } catch (e) { root = null }

// Pages, and the links between them.
var pages = 0, broken = [], brokenCount = 0, checked = 0
if (root) {
  var htmls = []
  walk(root, ['.html'], htmls, ['pagefind', '_astro'])
  pages = htmls.filter(function (f) { return path.basename(f) !== '404.html' }).length
  var seen = {}
  htmls.forEach(function (f) {
    var rel = path.relative(root, f).split(path.sep).join('/')
    var base = '/' + rel.replace(/(^|\/)index\.html$/, '$1')
    var text = ''
    try { if (fs.statSync(f).size <= MAX_BYTES) text = fs.readFileSync(f, 'utf8') } catch (e) { text = '' }
    var re = /<a\s[^>]*?href=(?:"([^"]*)"|'([^']*)')/gi, m
    while ((m = re.exec(text))) {
      var href = (m[1] !== undefined ? m[1] : m[2]).trim()
      if (!href || href[0] === '#' || /^[a-z][a-z0-9+.-]*:/i.test(href) || href.indexOf('//') === 0) continue
      var target
      try { target = decodeURIComponent(new URL(href, 'http://docs.invalid' + base).pathname) } catch (e) { continue }
      checked++
      var abs = path.join(root, target)
      var ok = false
      if (abs === root || abs.indexOf(root + path.sep) === 0) {
        try { var st = fs.statSync(abs); ok = st.isFile() || (st.isDirectory() && exists(path.join(abs, 'index.html'))) } catch (e) { ok = false }
      }
      if (!ok) {
        brokenCount++
        var k = base + ' ' + href
        if (!seen[k] && broken.length < MAX_BROKEN) { seen[k] = 1; broken.push({ page: base, href: href.slice(0, 200) }) }
      }
    }
  })
}

// The search index Starlight (Pagefind) builds beside the pages.
var entry = root ? readJson(path.join(root, 'pagefind', 'pagefind-entry.json')) : null
var search = entry ? {
  builtAt: mtime(path.join(root, 'pagefind', 'pagefind-entry.json')),
  pages: Object.keys(entry.languages || {}).reduce(function (n, l) { return n + (Number(entry.languages[l].page_count) || 0) }, 0),
  version: typeof entry.version === 'string' ? entry.version : null,
} : null

// Screenshots: every page that lists some, against the release in src/data/release.json.
var releaseRaw = readJson(path.join(SRC, 'src/data/release.json'))
var release = lib.readRelease(releaseRaw), policy = lib.shotPolicy(releaseRaw)
var manifest = readJson(path.join(SRC, 'src/data/shots.json')) || {}
var docsDir = path.join(SRC, 'src/content/docs')
var files = []
walk(docsDir, ['.md', '.mdx', '.markdown'], files, [])
var shotPages = [], shotProblems = [], total = 0, fresh = 0
files.sort().forEach(function (f) {
  var rel = path.relative(docsDir, f).split(path.sep).join('/')
  var text = ''
  try { text = fs.readFileSync(f, 'utf8') } catch (e) { return }
  var p = lib.pageShots(text, rel, policy)
  p.problems.forEach(function (m) { shotProblems.push({ page: rel, problem: m }) })
  if (!p.shots.length) return
  var rows = p.shots.map(function (s) {
    var key = lib.shotKey(p.slug, s.id), file = path.join(SRC, 'src/assets/shots', lib.shotPath(p.slug, s))
    var entryM = manifest[key]
    var state = lib.shotState(entryM, release, exists(file))
    total++; if (state === 'fresh') fresh++
    return { id: s.id, state: state, takenAt: entryM && typeof entryM.takenAt === 'string' ? entryM.takenAt : null }
  })
  shotPages.push({ slug: p.slug, path: rel, title: p.title, shots: rows, stale: rows.some(function (r) { return r.state !== 'fresh' }) })
})

var cmt = ''
try { cmt = fs.readFileSync(path.join(STATE, 'commit'), 'utf8').trim() } catch (e) { cmt = '' }
var out = {
  v: 1, mode: git ? 'git' : 'local', branch: git ? process.env.GIT_BRANCH : null, commit: cmt || null,
  build: { last: readJson(path.join(STATE, 'build.json')), ok: readJson(path.join(STATE, 'build-ok.json')) },
  site: { pages: pages, builtAt: root ? mtime(path.join(root, 'index.html')) : null },
  search: search,
  links: { checked: checked, brokenCount: brokenCount, broken: broken },
  release: release,
  shots: { total: total, fresh: fresh, pages: shotPages, problems: shotProblems.slice(0, 30) },
}
console.log('HPX_DOCS ' + JSON.stringify(out))
`

/** /usr/local/lib/docs-tools/shots.mjs: capture and merge. */
export const DOCS_SHOTS_MJS = String.raw`import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import dns from 'node:dns'
import net from 'node:net'
import { lib } from './lib.mjs'

const OUT = '` + SHOTS_OUT + String.raw`'
const SRC = process.env.DOCS_SRC || '/opt/docs/site'
const FILE = /^[A-Za-z0-9][A-Za-z0-9._-]*(\/[A-Za-z0-9][A-Za-z0-9._-]*)*\.(png|jpe?g|webp)$/i
const MARK_CSS = '.hpx-mark{outline:3px solid #2fd6e8 !important;outline-offset:4px !important;border-radius:8px !important;box-shadow:0 0 0 7px rgba(47,214,232,.22) !important;}'

// A header, record or page the repository holds is read only when it is a plain file there, never a link to something else on this machine.
function readJson(p) { try { if (!fs.lstatSync(p).isFile()) return null; return JSON.parse(fs.readFileSync(p, 'utf8')) } catch (e) { return null } }
function walk(dir, out) {
  var ents = []
  try { ents = fs.readdirSync(dir, { withFileTypes: true }) } catch (e) { return }
  ents.forEach(function (e) {
    var p = path.join(dir, e.name)
    if (e.isDirectory()) walk(p, out); else if (e.isFile() && /\.(mdx|md|markdown)$/i.test(e.name)) out.push(p)
  })
}

// What a capture may visit: only the hosts src/data/release.json names, and only at public addresses unless the host is listed
// in "shotHosts" on purpose. Each name is looked up here, and the browser is told to use exactly those answers (so a name that
// changes its answer later gets nowhere); every request the page makes, redirects included, must be to such a host.
async function approveHosts(hosts, policy) {
  var map = [], refused = {}, approved = {}
  for (var i = 0; i < hosts.length; i++) {
    var h = hosts[i], explicit = policy.explicit.indexOf(h) >= 0
    try {
      if (net.isIP(h)) {
        if (!explicit && lib.isPrivateAddress(h)) { refused[h] = h + ' is a private or local address, and is not listed in "shotHosts".'; continue }
        approved[h] = true; map.push('EXCLUDE ' + (h.indexOf(':') >= 0 ? '[' + h + ']' : h)); continue
      }
      var found = await dns.promises.lookup(h, { all: true })
      if (!found.length) { refused[h] = h + ' did not resolve.'; continue }
      var bad = found.filter(function (a) { return lib.isPrivateAddress(a.address) })
      if (bad.length && !explicit) { refused[h] = h + ' resolves to a private or local address (' + bad[0].address + '), and is not listed in "shotHosts".'; continue }
      approved[h] = true
      map.push('MAP ' + h + ' ' + (found[0].family === 6 ? '[' + found[0].address + ']' : found[0].address))
    } catch (e) { refused[h] = h + ' could not be looked up.' }
  }
  return { map: map, refused: refused, approved: approved }
}

async function capture(only) {
  // Clear the folder's contents, not the folder: it belongs to the browser's own account, and its parent does not.
  fs.mkdirSync(OUT, { recursive: true })
  fs.readdirSync(OUT).forEach(function (n) { fs.rmSync(path.join(OUT, n), { recursive: true, force: true }) })
  fs.mkdirSync(path.join(OUT, 'files'), { recursive: true })
  var raw = readJson(path.join(SRC, 'src/data/release.json'))
  var release = lib.readRelease(raw), policy = lib.shotPolicy(raw), base = policy.base
  var docsDir = path.join(SRC, 'src/content/docs'), files = []
  walk(docsDir, files)
  var todo = []
  files.sort().forEach(function (f) {
    var p = lib.pageShots(fs.readFileSync(f, 'utf8'), path.relative(docsDir, f), policy)
    if (only && p.slug !== only) return
    p.problems.forEach(function (m) { console.log('HPX_SHOT skip ' + p.slug + ' ' + m) })
    p.shots.forEach(function (s) { todo.push({ slug: p.slug, shot: s, file: lib.shotPath(p.slug, s) }) })
  })
  if (!todo.length) { console.log('HPX_ERROR No page lists any screenshots' + (only ? ' under the name ' + only : '') + '.'); process.exit(1) }
  var needed = []
  todo.forEach(function (t) { var h = t.shot.url.charAt(0) === '/' ? policy.baseHost : lib.hostOf(t.shot.url); if (h && needed.indexOf(h) < 0) needed.push(h) })
  var hosts = await approveHosts(needed, policy)
  var require = createRequire('` + SHOTS_TOOLS_DIR + String.raw`/')
  var puppeteer = require('puppeteer-core')
  var launch = ['--disable-gpu', '--disable-dev-shm-usage', '--hide-scrollbars', '--host-resolver-rules=' + hosts.map.concat(['MAP * ~NOTFOUND']).join(',')]
  var browser
  // The browser's own sandbox when the container allows it; without it, it still runs as the unprivileged build account, never root.
  try { browser = await puppeteer.launch({ executablePath: '/usr/bin/chromium', headless: true, args: launch }) }
  catch (e) { browser = await puppeteer.launch({ executablePath: '/usr/bin/chromium', headless: true, args: ['--no-sandbox'].concat(launch) }) }
  var manifest = {}, ok = 0, bad = 0, taken = {}
  try {
    for (var i = 0; i < todo.length; i++) {
      var t = todo[i], s = t.shot, key = lib.shotKey(t.slug, s.id)
      // A picture two pages list is taken once, the first way it is described.
      if (taken[t.file]) { manifest[key] = taken[t.file]; ok++; console.log('HPX_SHOT ok ' + key); continue }
      var page = await browser.newPage()
      try {
        var target = s.url.charAt(0) === '/' ? base + s.url : s.url
        var thost = lib.hostOf(target)
        if (hosts.refused[thost]) throw new Error(hosts.refused[thost])
        if (!hosts.approved[thost]) throw new Error(thost + ' is not a host this site allows screenshots from')
        await page.setViewport(s.viewport || { width: 1440, height: 900 })
        await page.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: 'reduce' }])
        await page.setRequestInterception(true)
        page.on('request', function (r) { if (/^https?:/i.test(r.url()) && hosts.approved[lib.hostOf(r.url())]) r.continue(); else r.abort() })
        await page.goto(target, { waitUntil: 'networkidle2', timeout: 45000 })
        if (s.wait) await page.waitForSelector(s.wait, { timeout: 20000 })
        await new Promise(function (r) { setTimeout(r, 2500) })
        var clicks = s.click || []
        for (var c = 0; c < clicks.length; c++) {
          var btn = await page.waitForSelector(clicks[c], { timeout: 8000 })
          await btn.click()
          await new Promise(function (r) { setTimeout(r, 1200) })
        }
        if (s.mark) {
          var target2 = await page.waitForSelector(s.mark, { timeout: 8000 })
          await page.addStyleTag({ content: MARK_CSS })
          await target2.evaluate(function (el, hasCrop) { if (!hasCrop) el.scrollIntoView({ block: 'nearest' }); el.classList.add('hpx-mark') }, !!s.crop)
          await new Promise(function (r) { setTimeout(r, 500) })
        }
        var out = path.join(OUT, 'files', t.file)
        fs.mkdirSync(path.dirname(out), { recursive: true })
        var ext = path.extname(t.file).toLowerCase()
        var opts = { path: out, type: ext === '.webp' ? 'webp' : ext === '.png' ? 'png' : 'jpeg' }
        if (opts.type !== 'png') opts.quality = 80
        if (s.selector) {
          var el = await page.waitForSelector(s.selector, { timeout: 20000 })
          await el.screenshot(opts)
        } else if (s.crop) { opts.clip = s.crop; await page.screenshot(opts) }
        else { var m = await page.$('main'); if (m) await m.screenshot(opts); else await page.screenshot(opts) }
        manifest[key] = taken[t.file] = { takenAt: new Date().toISOString(), release: release ? release.version : '' }
        ok++; console.log('HPX_SHOT ok ' + key)
      } catch (e) {
        bad++; console.log('HPX_SHOT fail ' + key + ' ' + String(e && e.message ? e.message : e).replace(/\s+/g, ' ').slice(0, 160))
      } finally { await page.close().catch(function () {}) }
    }
  } finally { await browser.close().catch(function () {}) }
  fs.writeFileSync(path.join(OUT, 'manifest-part.json'), JSON.stringify(manifest))
  console.log('HPX_CAPTURED ' + ok + ' ' + bad)
  process.exit(ok ? 0 : 1)
}

// Fold the last capture into a project: pictures into src/assets/shots, records into src/data/shots.json.
// The project is the repository's own, so a folder or file in it may be a link to somewhere else on this machine: every place a
// picture or the record is written must really be inside the project, and a link where a file goes is removed first.
function inside(root, p) { return p === root || p.indexOf(root + path.sep) === 0 }
function safeDir(root, d) {
  fs.mkdirSync(d, { recursive: true })
  return inside(root, fs.realpathSync(d))
}
function clearLink(p) { try { if (fs.lstatSync(p).isSymbolicLink()) fs.unlinkSync(p) } catch (e) { /* not there */ } }
function merge(repo) {
  var part = readJson(path.join(OUT, 'manifest-part.json'))
  if (!part) { console.log('HPX_ERROR There is no capture to put in.'); process.exit(1) }
  var root = fs.realpathSync(repo)
  var dest = path.join(repo, 'src/assets/shots')
  if (!safeDir(root, dest)) { console.log('HPX_ERROR The pictures folder points outside the project, so nothing was put in.'); process.exit(1) }
  var moved = 0
  function copyAll(dir, rel) {
    fs.readdirSync(dir, { withFileTypes: true }).forEach(function (e) {
      var r = rel ? rel + '/' + e.name : e.name
      if (e.isDirectory()) { copyAll(path.join(dir, e.name), r); return }
      // The browser's account wrote these: only plain files of a sane size and name go into the repository, never a link.
      if (!e.isFile() || !FILE.test(r) || fs.statSync(path.join(dir, e.name)).size > 20 * 1024 * 1024) return
      var to = path.join(dest, r)
      if (!safeDir(root, path.dirname(to))) return
      clearLink(to)
      fs.copyFileSync(path.join(dir, e.name), to); moved++
    })
  }
  copyAll(path.join(OUT, 'files'), '')
  var mpath = path.join(repo, 'src/data/shots.json')
  if (!safeDir(root, path.dirname(mpath))) { console.log('HPX_ERROR The data folder points outside the project, so nothing was put in.'); process.exit(1) }
  var cur = readJson(mpath) || {}
  Object.keys(part).forEach(function (k) { cur[k] = part[k] })
  clearLink(mpath)
  fs.writeFileSync(mpath, JSON.stringify(cur, null, 2) + '\n')
  console.log('HPX_MERGED ' + moved)
}

var cmd = process.argv[2]
if (cmd === 'capture') capture(process.argv[3] || '').catch(function (e) { console.log('HPX_ERROR ' + String(e && e.message ? e.message : e).slice(0, 200)); process.exit(1) })
else if (cmd === 'merge' && process.argv[3]) merge(process.argv[3])
else { console.log('usage: docs-shots ensure | capture [page] | merge PROJECT'); process.exit(2) }
`

/** The unprivileged account the build and the screenshot browser run as. It owns the site's working folders and nothing else: the deploy token is not readable by it. */
export const BUILD_USER = 'hpxbuild'
export const BUILD_USER_SH = `id ${BUILD_USER} >/dev/null 2>&1 || useradd --system --create-home --home-dir /var/lib/${BUILD_USER} --shell /usr/sbin/nologin ${BUILD_USER}`

/** /usr/local/bin/docs-shots */
export const DOCS_SHOTS_SH = String.raw`#!/bin/bash
# docs-shots ensure | capture [page-name] | merge PROJECT
# The browser and its driver are installed the first time a capture is asked for, not with the site.
ensure() {
  export DEBIAN_FRONTEND=noninteractive
  if ! [ -x /usr/bin/chromium ]; then echo "HPX_STEP Installing a headless browser (first use only)."; apt-get update -qq && apt-get install -y -qq chromium fonts-liberation fonts-noto-color-emoji || { echo "HPX_ERROR The browser could not be installed."; exit 1; }; fi
  if ! [ -d ` + SHOTS_TOOLS_DIR + String.raw`/node_modules/puppeteer-core ]; then
    echo "HPX_STEP Installing the screenshot driver (first use only)."
    mkdir -p ` + SHOTS_TOOLS_DIR + String.raw`; cd ` + SHOTS_TOOLS_DIR + String.raw`
    [ -f package.json ] || echo '{"private":true}' > package.json
    npm install --no-audit --no-fund --ignore-scripts puppeteer-core@` + PUPPETEER_VERSION + String.raw` >/dev/null 2>&1 || { echo "HPX_ERROR The screenshot driver could not be installed."; exit 1; }
  fi
}
unset GIT_BRANCH GIT_DIR_SERVED
[ -f /etc/hyperprox/site-git.env ] && . /etc/hyperprox/site-git.env
# A site served from GitLab is read from the checkout it was last built from, not from the first copy of the project.
if [ -n "$GIT_BRANCH" ]; then DS="` + STATE_DIR + String.raw`/src"; [ -n "$GIT_DIR_SERVED" ] && DS="$DS/$GIT_DIR_SERVED"; export DOCS_SRC="$DS"; fi
case "$1" in
  ensure) ensure ;;
  capture)
    ensure
    ` + BUILD_USER_SH + String.raw`
    # The browser opens pages the repository chose, so it runs as the build account, with nothing of root's in its environment.
    install -d -o ` + BUILD_USER + String.raw` -g ` + BUILD_USER + String.raw` -m 700 ` + SHOTS_OUT + String.raw`
    exec runuser -u ` + BUILD_USER + String.raw` -- env -i PATH=/usr/local/bin:/usr/bin:/bin HOME=/var/lib/` + BUILD_USER + String.raw` DOCS_SRC="$DOCS_SRC" /usr/local/bin/node ` + TOOLS_DIR + String.raw`/shots.mjs capture "$2" ;;
  merge) exec /usr/local/bin/node ` + TOOLS_DIR + String.raw`/shots.mjs merge "$2" ;;
  *) echo "usage: docs-shots ensure | capture [page-name] | merge PROJECT"; exit 2 ;;
esac
`

/** /usr/local/bin/docs-status */
export const DOCS_STATUS_SH = String.raw`#!/bin/bash
# One JSON line (HPX_DOCS ...): build, pages, search index, broken links, screenshot ages.
unset GIT_BRANCH GIT_DIR_SERVED WEB_ROOT
[ -f /etc/hyperprox/site-git.env ] && . /etc/hyperprox/site-git.env
export GIT_BRANCH GIT_DIR_SERVED WEB_ROOT
[ -n "$WEB_ROOT" ] || WEB_ROOT=/var/www/site
export WEB_ROOT
exec /usr/local/bin/node ` + TOOLS_DIR + String.raw`/status.mjs
`

/**
 * /usr/local/bin/docs-build. `build` runs in the current folder (site-deploy calls it in the source it just checked
 * out). `local` is for a site not served from GitLab: build /opt/docs/site, and publish only when the build worked, so a failed build
 * leaves the old site up.
 */
export const DOCS_BUILD_SH = String.raw`#!/bin/bash
# docs-build build | local
export ASTRO_TELEMETRY_DISABLED=1 CI=1 npm_config_update_notifier=false npm_config_fund=false npm_config_audit=false
STATE=` + STATE_DIR + String.raw`
case "$1" in
  build)
    [ -n "$npm_config_cache" ] || export npm_config_cache="$STATE/npm-cache"
    [ -f package.json ] || { echo "There is no package.json in this folder."; exit 1; }
    # Lifecycle scripts stay off: nothing a dependency ships is run as root. The site generator needs none.
    if [ -f package-lock.json ]; then npm ci --ignore-scripts --prefer-offline || exit 1; else npm install --ignore-scripts --prefer-offline || exit 1; fi
    npx --no-install astro build ;;
  local)
    SRC=/opt/docs/site; ROOT=/var/www/site
    mkdir -p "$STATE"
    exec 9>"$STATE/build.lock"
    flock -n 9 || { echo "HPX_BUSY"; exit 0; }
    record() {
      err=$(printf '%s' "$4" | tr -d '\000-\037"\\' | cut -c1-300)
      printf '{"status":"%s","at":%s,"seconds":%s,"commit":"%s","pages":%s,"error":"%s"}\n' "$1" "$(date +%s)" "$2" "$3" "$5" "$err" > "$STATE/build.json.tmp" && mv -f "$STATE/build.json.tmp" "$STATE/build.json"
      [ "$1" = ok ] && cp -f "$STATE/build.json" "$STATE/build-ok.json"
      return 0
    }
    start=$(date +%s)
    ` + BUILD_USER_SH + String.raw`
    # The build runs the project's own code: as the build account, which owns this folder and cannot read the deploy token.
    out=$(cd "$SRC" && timeout 1200 runuser -u ` + BUILD_USER + String.raw` -- env -i PATH=/usr/local/bin:/usr/bin:/bin HOME=/var/lib/` + BUILD_USER + String.raw` npm_config_cache=/var/lib/` + BUILD_USER + String.raw`/npm-cache ASTRO_TELEMETRY_DISABLED=1 CI=1 /usr/local/bin/docs-build build 2>&1); rc=$?
    pkill -u ` + BUILD_USER + String.raw` 2>/dev/null
    secs=$(( $(date +%s) - start ))
    if [ "$rc" -ne 0 ] || [ -L "$SRC/dist" ] || [ ! -f "$SRC/dist/index.html" ]; then
      clean=$(printf '%s' "$out" | sed 's/\x1b\[[0-9;]*[A-Za-z]//g' | grep -v '^[[:space:]]*\(at \|$\)' | grep -Ev '^(npm (warn|notice)|added [0-9]+ |up to date|[0-9]+ packages )' | grep -v '^[0-9][0-9]:[0-9][0-9]:[0-9][0-9] \[' | grep -v 'Stack trace')
      msg=$(printf '%s\n' "$clean" | head -5 | tr '\n' ' ')
      [ -n "$msg" ] || msg=$(printf '%s' "$out" | tail -3 | tr '\n' ' ')
      [ "$rc" -eq 124 ] && msg="The build ran for twenty minutes without finishing."
      record failed "$secs" "" "$msg" 0
      echo "HPX_ERROR The build failed, so the old site is still being served: $msg"; exit 1
    fi
    if [ -L "$ROOT" ]; then echo "HPX_ERROR This site is served from GitLab; rebuild it from there."; exit 1; fi
    mkdir -p "$ROOT"
    rsync -a --no-links --delete --chmod=D755,F644 "$SRC/dist/" "$ROOT/" || { record failed "$secs" "" "Copying the new build failed." 0; echo "HPX_ERROR Copying the new build failed."; exit 1; }
    pages=$(find "$ROOT" -name '*.html' ! -name 404.html ! -path '*/pagefind/*' | wc -l)
    record ok "$secs" "" "" "$pages"
    echo "HPX_OK $pages $secs" ;;
  *) echo "usage: docs-build build | local"; exit 2 ;;
esac
`

/** Everything the install script puts in place for the tools: libraries, the node package they read headers with, wrappers. */
export function toolsInstallScript(): string {
  const put = (path: string, tag: string, body: string, mode = '644') => `cat > ${path} <<'${tag}'\n${body}${tag}\nchmod ${mode} ${path}`
  return [
    `mkdir -p ${TOOLS_DIR}`,
    `( cd ${TOOLS_DIR} && [ -f package.json ] || echo '{"private":true,"type":"module"}' > package.json )`,
    `( cd ${TOOLS_DIR} && npm install --no-audit --no-fund --ignore-scripts yaml@${YAML_VERSION} >/dev/null )`,
    put(`${TOOLS_DIR}/lib.mjs`, 'HPXDOCSLIB', DOCS_LIB_MJS),
    put(`${TOOLS_DIR}/status.mjs`, 'HPXDOCSSTATUS', DOCS_STATUS_MJS),
    put(`${TOOLS_DIR}/shots.mjs`, 'HPXDOCSSHOTS', DOCS_SHOTS_MJS),
    put('/usr/local/bin/docs-status', 'HPXDOCSSTATUSSH', DOCS_STATUS_SH, '755'),
    put('/usr/local/bin/docs-shots', 'HPXDOCSSHOTSSH', DOCS_SHOTS_SH, '755'),
    put('/usr/local/bin/docs-build', 'HPXDOCSBUILD', DOCS_BUILD_SH, '755'),
  ].join('\n')
}
