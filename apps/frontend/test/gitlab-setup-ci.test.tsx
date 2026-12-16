// "Set up CI for this project": offered only when GitLab said for certain there is no .gitlab-ci.yml, goes through the
// same fix gate and confirm as every other action, and sends only the project (the server builds the YAML).
//   cd apps/frontend && node ../api/node_modules/tsx/dist/cli.mjs --tsconfig test/tsconfig.json --test test/gitlab-setup-ci.test.tsx
import "./css-stub"
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { needsCi } from '../components/plugins/gitlab/logic'

const src = readFileSync(new URL('../components/plugins/gitlab/GitlabPage.tsx', import.meta.url), 'utf8')

test('the button is offered only for a project known to have no CI file', () => {
  assert.equal(needsCi({ hasCi: false }), true)
  assert.equal(needsCi({ hasCi: true }), false)
  assert.equal(needsCi({ hasCi: null }), false, 'unknown is not "no CI"')
  assert.equal(needsCi({}), false)
})

test('the card button obeys the fix gate, and the dialog shows plain words and the YAML before anything is sent', () => {
  const btn = src.split('\n').find(l => l.includes('Set up CI for this project</button>')) ?? ''
  assert.match(btn, /needsCi\(p\) && <button/); assert.match(btn, /disabled=\{!fixState\(o\.actionsAllowed, canFix\)\.enabled\}/); assert.match(btn, /onClick=\{\(\) => onSetupCi\(p\)\}/)
  assert.match(src, /ci-proposal\/\$\{project\.id\}/)
  assert.match(src, /data-ci-plain/); assert.match(src, /data-ci-yaml/)
  assert.match(src, /act\(\{ action: 'setup-ci', project: project\.id \}\)/)
  assert.doesNotMatch(src, /action: 'setup-ci'[^)]*yaml/, 'the browser never sends YAML')
})
