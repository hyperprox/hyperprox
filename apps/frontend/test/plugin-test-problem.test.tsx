// What the plug-in settings dialog shows when Save and test fails (lib/plugin-test.ts, components/plugins/TestProblem.tsx):
// the kind of failure, the reason, what to do, and a "Use … instead" button only when an address that answers was found.
import './css-stub'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { renderToStaticMarkup } from 'react-dom/server'
import { createElement } from 'react'
import { testProblem, limitedRows, addressLabel } from '../lib/plugin-test'

test('a passing test, or a plug-in not set up yet, is no problem', () => {
  assert.equal(testProblem({ ok: true }), null)
  assert.equal(testProblem({ ok: false, code: 'not_configured', error: 'Not configured yet' }), null)
  assert.deepEqual(limitedRows({ ok: true, rows: [{ label: 'Version', value: 'v3.4.2' }, { label: 'Limited', value: 'Library totals: needs server.statistics' }] }), ['Library totals: needs server.statistics'])
})

test('no answer at all is still a reason with a next step', () => {
  const p = testProblem(null)!
  assert.equal(p.kind, 'other'); assert.ok(p.fix.length > 0)
  assert.equal(testProblem({ ok: false, kind: 'nonsense' as any, error: 'x' })!.kind, 'other')
})

function render(problem: any, withButton = true) {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { TestProblemNotice } = require('../components/plugins/TestProblem')
  return renderToStaticMarkup(createElement(TestProblemNotice, { problem, onUseAddress: withButton ? () => {} : undefined }))
}

test('a 403 shows the kind, the permission and what to do; no button', () => {
  const html = render(testProblem({ ok: false, kind: 'permission', permission: 'server.statistics', error: 'The key works, but it lacks the server.statistics permission.', fix: 'In Immich, edit the key and tick server.statistics.' }))
  assert.match(html, /Missing permission/); assert.match(html, /server\.statistics/); assert.match(html, /What to do/)
  assert.doesNotMatch(html, /instead/)
})

test('unreachable with a tailnet address that answers offers to use it', () => {
  const problem = testProblem({ ok: false, kind: 'unreachable', error: 'HyperProx has no route to 10.20.0.43.', fix: 'Immich answers on its tailnet address.', tryAddress: { url: 'http://100.101.102.103:2283', setting: 'url' } })!
  const html = render(problem)
  assert.match(html, /Could not reach it/); assert.match(html, /Use 100\.101\.102\.103:2283 instead/)
  assert.equal(addressLabel('not a url'), 'not a url')
})
