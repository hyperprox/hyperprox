// One ESLint worker: node lint.mjs <group>. Prints { files, problems: [{ rule, file, line, text, context, message }] } as JSON.
// The gate starts one per group; together they take a third of the time of a single process.
import { createRequire } from 'node:module'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const { FlatESLint } = createRequire(import.meta.url)('eslint/use-at-your-own-risk')
const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, '../..')
export const GROUPS = {
  api: ['apps/api/src/**/*.ts', 'packages/types/src/**/*.ts'],
  frontend: ['apps/frontend/{app,components,lib}/**/*.{ts,tsx}', 'apps/frontend/*.{ts,js}'],
  rest: ['apps/api/{test,scripts}/**/*.ts', 'apps/frontend/{test,scripts}/**/*.{ts,tsx,js}', 'apps/setup/**/*.{js,mjs}', 'packages/hardware/**/*.js', 'scripts/**/*.{mjs,cjs,ts}'],
}

const eslint = new FlatESLint({ cwd: root, overrideConfigFile: path.join(here, 'eslint.config.mjs') })
const out = []
const results = await eslint.lintFiles(GROUPS[process.argv[2]])
for (const res of results) {
  const file = path.relative(root, res.filePath).split(path.sep).join('/')
  const lines = fs.readFileSync(res.filePath, 'utf8').split('\n')
  const near = (i, step) => { for (i += step; i >= 0 && i < lines.length; i += step) if (lines[i].trim()) return lines[i].trim(); return '' }
  const add = (rule, n, message) => out.push({ rule, file, line: n, text: (lines[n - 1] ?? '').trim(), context: near(n - 1, -1) + '\n' + near(n - 1, 1), message })
  for (const m of res.messages) {
    if (m.message.startsWith('Definition for rule')) continue   // a comment naming a rule this gate does not run
    add((m.ruleId ?? 'parse-error').replace(/^.*\//, ''), m.line ?? 1, m.message.split('\n')[0])
  }
  lines.forEach((l, i) => {
    if (/(\/\/|\/\*)\s*(eslint-disable|jscpd:ignore-start)/.test(l) && !/\s--\s+\S/.test(l)) add('disable-needs-reason', i + 1, 'A check is switched off here without a reason.')
  })
}
process.stdout.write(JSON.stringify({ files: results.length, problems: out }))
