// Cancel and roll back, page side: what an install offers at each stage, and how the roll-back reads.
//   cd apps/frontend && node ../api/node_modules/tsx/dist/cli.mjs --tsconfig test/tsconfig.json --test test/install-cancel.test.tsx
import { test } from 'node:test'
import assert from 'node:assert/strict'
import './css-stub'
import { renderToStaticMarkup } from 'react-dom/server'
import { installActions } from '../lib/install-actions'
import { RollbackSteps } from '../components/catalogue/RollbackSteps'

test('running: Cancel is offered, then "cancelling" once asked, and never past the last safe point', () => {
  assert.deepEqual(installActions({ status: 'running' }), { canCancel: true, cancelling: false, canRollBack: false, retry: false, watching: true })
  assert.deepEqual(installActions({ status: 'running', cancelRequested: true }), { canCancel: false, cancelling: true, canRollBack: false, retry: false, watching: true })
  assert.equal(installActions({ status: 'running', settling: true }).canCancel, false)
})

test('failed: Roll back is offered when it made something, not when it made nothing, and not twice', () => {
  assert.equal(installActions({ status: 'failed', created: true }).canRollBack, true)
  assert.equal(installActions({ status: 'interrupted', created: true }).canRollBack, true)
  assert.equal(installActions({ status: 'failed' }).canRollBack, false)
  assert.equal(installActions({ status: 'failed', created: true, removed: true }).canRollBack, false)
  assert.equal(installActions({ status: 'failed', created: true, rollback: { status: 'done', steps: [] } }).canRollBack, false)
  assert.equal(installActions({ status: 'completed', created: true }).canRollBack, false)
})

test('a roll-back that left something offers Retry; while it runs the page keeps watching and offers nothing', () => {
  const left = installActions({ status: 'failed', created: true, cancelled: true, rollback: { status: 'failed', steps: [], left: ['x'] } })
  assert.deepEqual([left.canRollBack, left.retry], [true, true])
  const going = installActions({ status: 'failed', created: true, rollback: { status: 'running', steps: [] } })
  assert.deepEqual([going.canRollBack, going.canCancel, going.watching], [false, false, true])
  assert.equal(installActions(null).watching, false)
})

test('the roll-back reads as steps, then the plain summary; a failure is an alert that says what is left', () => {
  const ok = renderToStaticMarkup(<RollbackSteps rollback={{ status: 'done', steps: [{ id: 'container', label: 'Stop and remove CT 105', status: 'done' }], summary: 'Rolled back: removed CT 105.' }} />)
  assert.match(ok, /Stop and remove CT 105/); assert.match(ok, /Rolled back: removed CT 105\./); assert.doesNotMatch(ok, /role="alert"/)
  const bad = renderToStaticMarkup(<RollbackSteps rollback={{ status: 'failed', steps: [{ id: 'published', label: 'Remove its public name', status: 'failed', detail: 'The proxy host was kept: proxy unreachable' }], summary: 'Rolled back part of it: removed CT 105. Still there: its proxy host. Retry to finish the roll-back.' }} />)
  assert.match(bad, /role="alert"/); assert.match(bad, /Still there: its proxy host/); assert.match(bad, /proxy unreachable/)
})
