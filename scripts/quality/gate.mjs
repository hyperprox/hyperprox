#!/usr/bin/env node
// The code-quality gate. `pnpm quality` runs it, on a laptop and in CI alike.
//
//   pnpm quality                    check; fails on any problem that is not in the recorded baseline
//   pnpm quality:shrink             take fixed problems out of the baseline (it can never add one)
//   pnpm quality:shrink --many-fixed   the same after a big clean-up, when more than half of a list is gone
//   pnpm quality:accept "reason"    record today's new problems anyway, with the reason, for a reviewer to see
//
// It checks: dead code (knip), duplicated code (jscpd, and copies.mjs for exact copies), common mistakes (ESLint) and file size.
// scripts/quality/baseline/ holds the problems that existed when a check was added. That list may only shrink: CI also
// compares it with the branch point, and an addition without an entry in accepted.json fails. See "Quality gate" in CONTRIBUTING.md.
import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { findCopies, joinCopies } from './copies.mjs'
import { tooFew, withoutBase } from './sanity.mjs'
import { compare, compareClones } from './ratchet.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, '../..')
process.chdir(root)
const BASE_DIR = 'scripts/quality/baseline'
const ACCEPTED = `${BASE_DIR}/accepted.json`
const WARN_LINES = 1000, MAX_LINES = 1500
const CLONE_LINES = 10, CLONE_TOKENS = 60
const KINDS = ['dead-code', 'duplicates', 'copies', 'mistakes', 'file-size']
const args = process.argv.slice(2).filter(a => a !== '--')
const mode = args.includes('--shrink') ? 'shrink' : args.includes('--accept') ? 'accept' : 'check'

const FIX = {
  files: 'Nothing imports this file. Delete it, or if something outside the code starts it, add it as an entry in scripts/quality/knip.json.',
  dependencies: 'Nothing uses this package. Remove it from package.json.',
  devDependencies: 'Nothing uses this package. Remove it from package.json.',
  optionalPeerDependencies: 'Add the package to package.json, or stop importing it.',
  unlisted: 'This package is imported but not in package.json. Add it there.',
  unresolved: 'This import points at nothing. Fix the path.',
  exports: 'Nothing uses this. Delete it.',
  types: 'Nothing uses this type. Delete it.',
  duplicates: 'The same thing is exported under two names. Keep one.',
  clone: 'This block already exists. Move it into one shared function and call it from both places.',
  'copied-block': 'These lines already exist. Move them into one shared function and call it from both places.',
  'no-empty': 'Handle the error, or write a comment in the block saying why it is safe to ignore.',
  'no-unused-vars': 'Delete it. For a parameter that has to stay, start its name with _.',
  'no-explicit-any': 'Give it a real type, or `unknown` and check it before use.',
  'no-floating-promises': 'If this fails, nobody finds out. `await` it, or add `.catch(...)` that handles the error.',
  'no-misused-promises': 'An async function is used where its result is ignored or tested. Await it, or wrap it and handle its errors.',
  'exhaustive-deps': 'Add the missing value to the dependency list, or move it inside the effect.',
  'rules-of-hooks': 'Call hooks at the top of a component, never inside a condition, loop or callback.',
  'ban-ts-comment': 'Fix the type error, or say after the comment why it has to be ignored.',
  'disable-needs-reason': 'Add the reason after the rule name: `// eslint-disable-next-line rule-name -- why`.',
  'too-long': `Split it. New files stop at ${MAX_LINES} lines, and a longer old file may only get shorter.`,
}

const sha = (s, n = 10) => createHash('sha256').update(s).digest('hex').slice(0, n)
const git = (a, env) => execFileSync('git', a, { encoding: 'utf8', maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, ...env } })
const tryGit = (a, env) => { try { return git(a, env) } catch { return null /* not a repository, or no such commit */ } }
const read = f => fs.readFileSync(f, 'utf8')
const countLines = s => s.split('\n').length - (s.endsWith('\n') ? 1 : 0)
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hpx-quality-'))
process.on('exit', () => fs.rmSync(tmp, { recursive: true, force: true }))

function run(cmd, argv, heap = 4096) {
  return new Promise((resolve, reject) => {
    const env = { ...process.env, NODE_OPTIONS: `--max-old-space-size=${heap}` }
    const p = spawn(cmd, argv, { env, stdio: ['ignore', 'pipe', 'pipe'] })
    let out = '', err = ''
    p.stdout.on('data', d => { out += d })
    p.stderr.on('data', d => { err += d })
    p.on('error', reject)
    p.on('close', code => (code === 0 ? resolve(out) : reject(new Error(`${path.basename(argv[0] ?? cmd)} failed (${code}):\n${(err || out).slice(-2000)}`))))
  })
}

/** Stops the gate when a check read far fewer files than there are. */
function mustHaveRead(kind, files, expected) {
  const why = tooFew({ kind, files, expected, found: 0, recorded: 0 })
  if (why) throw new Error(why)
}
const CODE = /\.(ts|tsx|js|jsx|mjs|cjs)$/
const productFiles = pattern => sourceFiles().filter(f => pattern.test(f) && !NOT_PRODUCT.test(f))

// ── The checks. Each returns [{ rule, file, line, fp, text, message, size? }]. ──────────────────────────────────────
async function deadCode() {
  const { issues } = JSON.parse(await run('node_modules/.bin/knip', ['-c', 'scripts/quality/knip.json', '--no-exit-code', '--no-progress', '--reporter', 'json']))
  const out = []
  for (const i of issues) for (const [rule, list] of Object.entries(i)) {
    if (!Array.isArray(list)) continue
    for (const x of list) {
      const name = Array.isArray(x) ? x.map(y => y.name).join(', ') : x.name
      const own = rule === 'files'
      out.push({ rule, file: own ? name : i.file, line: (Array.isArray(x) ? x[0].line : x.line) ?? 1, fp: own ? sha(read(name)) : sha(name), text: own ? 'unused file' : name, message: own ? 'unused file' : `${name} (${rule})` })
    }
  }
  return out
}

async function duplicates() {
  const skip = ['node_modules', '.next*', 'dist*', 'public', 'test', 'local-plugins', '.pnpm-store', '.ci-tools', '.pw'].map(d => `**/${d}/**`).join(',')
  await run('node_modules/.bin/jscpd', ['.', '-l', String(CLONE_LINES), '-k', String(CLONE_TOKENS), '-x', '100000', '--max-size', '10mb', '-f', 'typescript,tsx,javascript,jsx', '-i', skip, '-r', 'json', '-o', tmp, '--silent'])
  const report = JSON.parse(read(path.join(tmp, 'jscpd-report.json')))
  mustHaveRead('duplicates', report.statistics?.total?.sources, productFiles(CODE).length)
  return report.duplicates.map(d => {
    const lines = d.fragment.split('\n').map(l => l.replace(/\s+/g, '')).filter(Boolean)
    const at = f => `${f.name}:${f.start}`
    return { rule: 'clone', file: [d.firstFile.name, d.secondFile.name].sort().join(' + '), line: d.firstFile.start, where: `${at(d.firstFile)} and ${at(d.secondFile)}`, fp: sha(lines.join('\n')), text: lines.map(l => sha(l, 4)).join(' '), size: d.lines, message: `the same ${d.lines} lines twice` }
  })
}

const SOURCE = /\.(ts|tsx|mjs|cjs|js|jsx|py|sh|ps1|css)$/
const NOT_PRODUCT = /(^|\/)(node_modules|\.next[^/]*|dist[^/]*|public|test|vendor|generated|local-plugins|\.pnpm-store|\.ci-tools)\//
function copies() {
  const files = productFiles(SOURCE)
  mustHaveRead('copies', files.length, 1)
  return findCopies(files.map(file => ({ file, text: read(file) })))
}

async function mistakes() {
  if (!prismaReady()) console.log('note: run `pnpm --filter @hyperprox/api exec prisma generate` first, or database calls have no types to check')
  const groups = { api: /^apps\/api\/src\//, frontend: /^apps\/frontend\/(app|components|lib)\//, rest: /^apps\/(api|frontend)\/test\// }
  const parts = await Promise.all(Object.entries(groups).map(async ([g, where]) => {
    const { files, problems } = JSON.parse(await run(process.execPath, [path.join(here, 'lint.mjs'), g]))
    mustHaveRead(`mistakes (${g})`, files, sourceFiles().filter(f => where.test(f) && CODE.test(f) && !f.includes('/local-plugins/')).length)
    return problems
  }))
  return parts.flat().map(({ context, ...m }) => ({ ...m, fp: sha(`${m.text}\n${context}`), text: m.text.slice(0, 80) }))
}
// Without the generated client every database call is untyped, and a forgotten await on one would go unseen.
function prismaReady() {
  const types = path.join(fs.realpathSync('apps/api/node_modules/@prisma/client'), '../../.prisma/client/index.d.ts')
  return fs.existsSync(types) && read(types).includes('PrismaClientOptions')
}

const sourceFiles = () => git(['ls-files', '-co', '--exclude-standard']).split('\n').filter(f => f && fs.existsSync(f))
function fileSize() {
  const files = sourceFiles().filter(f => CODE.test(f) && (!f.endsWith('.d.ts') || f.startsWith('packages/types/')))
  const long = files.map(f => ({ rule: 'too-long', file: f, line: 1, fp: 'size', text: 'size', size: countLines(read(f)) })).filter(p => p.size > WARN_LINES)
  const warn = long.filter(p => p.size <= MAX_LINES).sort((a, b) => b.size - a.size)
  if (warn.length) console.log(`warning: ${warn.length} files are over ${WARN_LINES} lines (they fail at ${MAX_LINES}): ${warn.slice(0, 5).map(p => `${p.file} ${p.size}`).join(', ')}${warn.length > 5 ? ', ...' : ''}`)
  return long.filter(p => p.size > MAX_LINES).map(p => ({ ...p, message: `${p.size} lines` }))
}

// ── The baseline files: { file: ["rule fingerprint [size] text", ...] }, one problem a line so a diff can be read. ──
const pack = list => {
  const by = {}
  for (const p of [...list].sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0))) (by[p.file] ??= []).push([p.rule, p.fp, p.size ?? '-', p.text].join(' '))
  for (const f in by) by[f].sort()
  return JSON.stringify(by, null, 1) + '\n'
}
const unpack = json => Object.entries(JSON.parse(json)).flatMap(([file, list]) => list.map(s => {
  const [, rule, fp, size, text] = /^(\S+) (\S+) (\S+) (.*)$/.exec(s)
  return { rule, file, fp, text, ...(size === '-' ? {} : { size: Number(size) }) }
}))
const baselineFile = kind => `${BASE_DIR}/${kind}.json`
const compareFor = kind => (kind === 'duplicates' ? compareClones : compare)

/** Files renamed since `commit`, uncommitted and untracked ones included: old path -> new path. */
function renamesSince(commit) {
  const map = new Map()
  if (!commit) return map
  const index = path.join(tmp, 'index'), env = { GIT_INDEX_FILE: index }
  fs.copyFileSync(git(['rev-parse', '--git-path', 'index']).trim(), index)
  tryGit(['add', '-N', '.'], env)
  for (const l of (tryGit(['diff', '--find-renames=50%', '-l0', '--diff-filter=R', '--name-status', commit], env) ?? '').split('\n')) {
    const [, from, to] = l.split('\t')
    if (to) map.set(from, to)
  }
  return map
}

function branchPoint() {
  const out = execFileSync('bash', ['-c', '. scripts/ci-range.sh; printf %s "$CI_BASE"'], { encoding: 'utf8' })
  if (out.trim()) return out.trim()
  // A scheduled or hand-started pipeline on main names no earlier commit: compare with the one before this.
  const main = process.env.CI_DEFAULT_BRANCH ?? 'main'
  return process.env.CI_COMMIT_BRANCH === main ? tryGit(['rev-parse', '--verify', '-q', 'HEAD~1'])?.trim() || null : null
}

const forShow = (kind, list) => (kind === 'copies' ? joinCopies(list) : list)
const at = p => p.where ?? `${p.file}:${p.line ?? 1}`
function show(list) {
  const by = Map.groupBy(list, p => p.rule)
  for (const [rule, ps] of by) {
    console.log(`\n  ${rule} (${ps.length})`)
    for (const p of ps.slice(0, 40)) console.log(`    ${at(p)}  ${p.message ?? p.text}`)
    if (ps.length > 40) console.log(`    ... and ${ps.length - 40} more`)
    console.log(`    How to fix: ${FIX[rule] ?? 'See the message above.'}`)
  }
}

async function main() {
  const reason = args.filter(a => !a.startsWith('--')).join(' ').trim()
  if (mode !== 'check' && process.env.CI) throw new Error('The baseline is changed by a person and committed, never by CI.')
  if (mode === 'accept' && reason.length < 15) throw new Error('Say why these problems should stay: pnpm quality:accept "the reason, in a sentence"')

  const started = Date.now()
  const timed = async (kind, fn) => { const t = Date.now(); const found = await fn(); return [kind, found, ((Date.now() - t) / 1000).toFixed(0)] }
  const results = await Promise.all([timed('dead-code', deadCode), timed('duplicates', duplicates), timed('copies', copies), timed('mistakes', mistakes), timed('file-size', fileSize)])

  const last = (tryGit(['log', '-1', '--format=%H', '--', BASE_DIR]) ?? '').trim()
  const renames = renamesSince(last)
  const accepted = fs.existsSync(ACCEPTED) ? JSON.parse(read(ACCEPTED)) : []
  let failed = false, fixed = 0
  for (const [kind, found, secs] of results) {
    const file = baselineFile(kind)
    const starting = !fs.existsSync(file)
    const recorded = starting ? [] : unpack(read(file))
    const doubt = tooFew({ kind, found: found.length, recorded: recorded.length, manyFixed: mode === 'shrink' && args.includes('--many-fixed') })
    if (doubt) throw new Error(doubt)
    const { fresh, matched, gone } = compareFor(kind)(found, recorded, renames)
    // A long file that grew is not a fixed problem next to a new one: say what it was.
    const grown = kind === 'file-size' ? fresh.filter(p => gone.some(e => (renames.get(e.file) ?? e.file) === p.file)) : []
    for (const p of grown) p.message += `, ${gone.find(e => (renames.get(e.file) ?? e.file) === p.file).size} in the baseline`
    fixed += gone.length - grown.length
    console.log(`${fresh.length && mode === 'check' ? 'FAIL' : 'ok  '} ${kind.padEnd(10)} ${found.length} found, ${fresh.length} new or worse, ${gone.length - grown.length} fixed (${secs} s)`)
    if (mode === 'check') {
      if (fresh.length) { failed = true; show(forShow(kind, fresh)) }
      continue
    }
    const keep = [...matched.keys(), ...(mode === 'accept' ? fresh : [])]
    fs.mkdirSync(BASE_DIR, { recursive: true })
    fs.writeFileSync(file, pack(keep))
    if (mode === 'shrink' && fresh.length) console.log(`     the ${fresh.length} new ones were not added; run pnpm quality to see them`)
    if (mode === 'accept' && !starting) for (const p of fresh) {
      accepted.push({ date: new Date().toISOString().slice(0, 10), reason, kind, rule: p.rule, file: p.file, fp: p.fp, ...(p.size ? { size: p.size } : {}) })
      console.log(`     accepted: ${at(p)} ${p.message ?? p.rule}`)
    }
  }
  if (mode !== 'check') {
    fs.writeFileSync(ACCEPTED, JSON.stringify(accepted, null, 1) + '\n')
    console.log(`\nBaseline written. Commit ${BASE_DIR}/ with your change.`)
    return
  }
  if (!checkBaseline(accepted)) failed = true
  if (fixed) console.log(`\n${fixed} recorded problems are gone. Run \`pnpm quality:shrink\` and commit the result, so they cannot come back.`)
  console.log(failed
    ? '\nThe quality gate failed: fix the problems listed above. They are new or worse on this branch; old ones are not counted.'
    : '\nThe quality gate passed.')
  console.log(`(${((Date.now() - started) / 1000).toFixed(0)} s)`)
  process.exitCode = failed ? 1 : 0
}

/** The baseline may only shrink: everything in it was there at the branch point, or is accepted by name with a reason. */
function checkBaseline(accepted) {
  const base = branchPoint()
  if (!base) {
    const { ok, message } = withoutBase(!!process.env.CI)
    console.log(`\n${message}`)
    return ok
  }
  const then = f => tryGit(['show', `${base}:${f}`])
  const renames = renamesSince(base)
  const before = new Set(JSON.parse(then(ACCEPTED) ?? '[]').map(a => JSON.stringify(a)))
  const added = accepted.filter(a => !before.has(JSON.stringify(a)))
  let ok = true
  for (const kind of KINDS) {
    const old = then(baselineFile(kind))
    if (old === null || !fs.existsSync(baselineFile(kind))) continue
    const { fresh } = compareFor(kind)(unpack(read(baselineFile(kind))), unpack(old), renames)
    for (const p of fresh) {
      const i = added.findIndex(a => a.kind === kind && a.rule === p.rule && a.file === p.file && a.fp === p.fp && a.size === p.size)
      if (i >= 0) { console.log(`ACCEPTED on this branch: ${p.file} ${p.rule} ${p.text.slice(0, 60)} - "${added[i].reason}" (${added[i].date})`); added.splice(i, 1); continue }
      if (ok) console.log('\nFAIL the baseline grew. It may only shrink: fix the problem, or record it with `pnpm quality:accept "reason"`.')
      ok = false
      console.log(`    ${baselineFile(kind)}: ${p.file} ${p.rule} ${p.text.slice(0, 60)}`)
    }
  }
  const own = (tryGit(['diff', '--name-only', base, '--', 'scripts/quality', ':!scripts/quality/baseline']) ?? '').trim()
  if (own) console.log(`\nnote: this branch changes the gate itself, so review these with care: ${own.split('\n').join(', ')}`)
  return ok
}

main().catch(e => { console.error(`The quality gate could not run: ${e.message}`); process.exitCode = 2 })
