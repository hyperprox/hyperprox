// The Infrastructure page: one failing part shows an inline card, not the whole-page error; the HA badge map never
// throws on an answer without data (the "reading 'ct:201'" crash a stub API caused).
//   cd apps/frontend && node ../api/node_modules/tsx/dist/cli.mjs --tsconfig test/tsconfig.json --test test/infra-boundary.test.tsx
import './css-stub'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { renderToStaticMarkup } from 'react-dom/server'
import { SectionBoundary, sectionErrorText } from '../components/layout/SectionBoundary'
import { badgeMap } from '../components/ha/HaBadge'

test('a section that failed shows a plain inline card and a retry, never the error text', () => {
  const b = new SectionBoundary({ what: 'guest list', children: <p>rows</p> })
  assert.match(renderToStaticMarkup(<>{b.render()}</>), /rows/)
  b.state = { ...b.state, ...SectionBoundary.getDerivedStateFromError() }
  const html = renderToStaticMarkup(<>{b.render()}</>)
  assert.ok(html.includes(sectionErrorText('guest list')))
  assert.match(html, /Try again/)
  assert.doesNotMatch(html, /rows|TypeError|ct:201/)
})

test('the HA badge map is an object whatever the answer carried', () => {
  for (const data of [undefined, null, 'x', 3, [1]]) assert.deepEqual(badgeMap(data), {})
  const real = { 'ct:201': { sid: 'ct:201', protected: true, state: 'started', home: 'prefer', homeNodes: ['alpha'], warn: null } }
  assert.equal(badgeMap(real)['ct:201']?.state, 'started')
  assert.equal(badgeMap(undefined)['ct:201'], undefined)
})
